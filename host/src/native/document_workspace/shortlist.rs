//! Durable references to checked Workspace previews, scoped to a profile or a View.

use std::fs::File;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Result as AnyResult, ensure};
use brauser_protocol::{
    ClearWorkspaceViewPinsRequest, ErrorCode, KeepWorkspaceDocumentRequest,
    ListWorkspaceShortlistRequest, OpenWorkspaceShortlistItemRequest, PROTOCOL_VERSION,
    RemoveWorkspaceShortlistItemRequest, Response, WorkspaceDocumentKept, WorkspaceShortlist,
    WorkspaceShortlistDocument, WorkspaceShortlistEntry, WorkspaceShortlistRemoved,
    WorkspaceShortlistState as State, WorkspaceViewPinsCleared,
};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{
    CheckedRead, Kind, Location, MAX_DEPTH, ReadEvidence, Workspace, digest, document,
    document_key, knowledge_exclusions, knowledge_path_excluded, open_child, preview_body,
    read_checked, refresh_config, relative_parts,
};
#[cfg(target_os = "macos")]
use super::{checked_file, same_occupant};
use crate::config::{ConfigLock, ConfigStore};
use crate::knowledge_search::Settings;
use crate::layout::SUMMARIES_DIR;
use crate::native::error;
use crate::presentation::plain_line;
use crate::vault::stash_search::{Inspection, Occupant};
use crate::vault::{TempFileCleanup, open_selected_root, sync_directory};

type Hash = [u8; 32];
type Result<T> = std::result::Result<T, Refusal>;

const STORE: &str = "workspace-shortlist.json";
const VIEW_STORE: &str = "workspace-view-pins.json";
const FORMAT: u32 = 1;
const MAX_ITEMS: usize = 32;
const MAX_TOTAL: usize = 256;
const MAX_LOCATOR_BYTES: usize = 1024;
const MAX_STORE_BYTES: u64 = 1024 * 1024;
const PROOF_LIFETIME: Duration = Duration::from_secs(5 * 60);

#[derive(Clone, Copy, Debug)]
enum Refusal {
    Invalid,
    Stale,
    Store,
    Full,
}

impl Refusal {
    fn response(self, id: &str, kind: StoreKind) -> Response {
        let (code, message) = match (self, kind) {
            (Self::Invalid, StoreKind::WorkspaceShortlist) => {
                (ErrorCode::InvalidRequest, "Invalid Shortlist reference.")
            }
            (Self::Stale, StoreKind::WorkspaceShortlist) => (
                ErrorCode::Conflict,
                "The document or Shortlist changed. Refresh and try again.",
            ),
            (Self::Store, StoreKind::WorkspaceShortlist) => (
                ErrorCode::InvalidConfig,
                "Brauser could not read or save the Shortlist.",
            ),
            (Self::Full, StoreKind::WorkspaceShortlist) => (
                ErrorCode::Conflict,
                "The Shortlist is full. Remove a reference before keeping another.",
            ),
            (Self::Invalid, StoreKind::WorkspaceViewPins) => {
                (ErrorCode::InvalidRequest, "Invalid View pin reference.")
            }
            (Self::Stale, StoreKind::WorkspaceViewPins) => (
                ErrorCode::Conflict,
                "The document or View pins changed. Refresh and try again.",
            ),
            (Self::Store, StoreKind::WorkspaceViewPins) => (
                ErrorCode::InvalidConfig,
                "Brauser could not read or save View pins.",
            ),
            (Self::Full, StoreKind::WorkspaceViewPins) => (
                ErrorCode::Conflict,
                "The View pin limit was reached. Unpin a document before adding another.",
            ),
        };
        error(id, code, message)
    }
}

pub(super) fn invalid(id: &str) -> Response {
    Refusal::Invalid.response(id, StoreKind::WorkspaceShortlist)
}

pub(super) fn profile_digest(key: &str) -> Option<Hash> {
    if !crate::stash::valid_id(key) {
        return None;
    }
    Some(digest(key.as_bytes()))
}

pub(super) fn valid_uuid(value: &str) -> bool {
    value.len() == 36
        && Uuid::parse_str(value).is_ok_and(|id| {
            id.get_version_num() == 4
                && id.get_variant() == uuid::Variant::RFC4122
                && id.hyphenated().to_string() == value
        })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
enum Collection {
    Shortlist(Hash),
    View(ViewKey),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ViewKey {
    profile: Hash,
    view_id: String,
}

impl Collection {
    fn kind(&self) -> StoreKind {
        StoreKind::for_view(matches!(self, Self::View(_)))
    }

    fn valid(&self) -> bool {
        match self {
            Self::Shortlist(_) => true,
            Self::View(key) => valid_uuid(&key.view_id),
        }
    }
}

fn collection(profile_key: &str, view_id: Option<&str>) -> Result<Collection> {
    let profile = profile_digest(profile_key).ok_or(Refusal::Invalid)?;
    match view_id {
        None => Ok(Collection::Shortlist(profile)),
        Some(view_id) if valid_uuid(view_id) => Ok(Collection::View(ViewKey {
            profile,
            view_id: view_id.into(),
        })),
        Some(_) => Err(Refusal::Invalid),
    }
}

fn entry_request(key: &str, view_id: Option<&str>, id: &str) -> Result<Collection> {
    if !valid_uuid(id) {
        return Err(Refusal::Invalid);
    }
    collection(key, view_id)
}

/// Sample a transient instance for comparing checked handles during one
/// scan or read. macOS device numbers are valid for this comparison.
pub(super) fn instance(file: &File) -> Option<Hash> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;

        let metadata = file.metadata().ok()?;
        unix_instance(
            metadata.dev(),
            metadata.ino(),
            metadata.created().ok()?,
            None,
        )
    }
    #[cfg(windows)]
    {
        let info = winapi_util::file::information(file).ok()?;
        let index = info.file_index();
        let created = info.creation_time()?;
        if index == 0 || created == 0 {
            return None;
        }
        let value = ("windows", info.volume_serial_number(), index, created);
        Some(digest(&serde_json::to_vec(&value).ok()?))
    }
}

#[cfg(unix)]
fn unix_instance(
    device: u64,
    inode: u64,
    created: std::time::SystemTime,
    volume: Option<[u8; 16]>,
) -> Option<Hash> {
    let (before_epoch, birth) = match created.duration_since(std::time::UNIX_EPOCH) {
        Ok(birth) => (false, birth),
        Err(error) => (true, error.duration()),
    };
    if inode == 0 || birth.is_zero() {
        return None;
    }
    let birth = (before_epoch, birth.as_secs(), birth.subsec_nanos());
    let bytes = match volume {
        Some(volume) => serde_json::to_vec(&("macos-volume", volume, inode, birth)),
        None => serde_json::to_vec(&(
            std::env::consts::OS,
            device,
            inode,
            birth.0,
            birth.1,
            birth.2,
        )),
    };
    Some(digest(&bytes.ok()?))
}

/// A UUID-backed grant uses the volume of the actual opened object. Failure
/// to verify that volume cannot silently turn into an exact Unix identity.
fn persisted_instance(file: &File, uuid_backed: bool, observed: Hash) -> Option<Hash> {
    #[cfg(target_os = "macos")]
    if uuid_backed {
        use std::os::unix::fs::MetadataExt;

        let metadata = file.metadata().ok()?;
        let volume = crate::folder_identity::volume_uuid(file, &metadata).ok()??;
        return unix_instance(
            metadata.dev(),
            metadata.ino(),
            metadata.created().ok()?,
            Some(volume),
        );
    }
    let _ = (file, uuid_backed);
    Some(observed)
}

struct Scope {
    binding: Hash,
    root: Dir,
    selected_path: PathBuf,
    excluded: Vec<PathBuf>,
    uuid_backed: bool,
    opened_instances: (Hash, Hash),
}

impl Scope {
    fn open(config: &ConfigStore, kind: Kind) -> Option<Self> {
        let storage = config.snapshot().storage.as_ref()?;
        let (chosen, grant) = match kind {
            Kind::Knowledge => (
                config.knowledge_base_dir()?,
                config.knowledge_base_identity()?,
            ),
            Kind::Summary if storage.summaries_dir.as_deref() == Some(SUMMARIES_DIR) => {
                (PathBuf::from(&storage.root), config.root_identity()?)
            }
            Kind::Summary | Kind::Capture => return None,
        };
        let excluded = if kind == Kind::Knowledge {
            let (whole, excluded) = knowledge_exclusions(config);
            if whole {
                return None;
            }
            excluded
        } else {
            Vec::new()
        };
        let inspected = chosen.symlink_metadata().ok()?;
        if !inspected.is_dir() {
            return None;
        }
        let canonical = chosen.canonicalize().ok()?;
        let (selected, _) = open_selected_root(&chosen, Some(grant)).ok()?;
        let held = selected.try_clone().ok()?.into_std_file();
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            // The legacy by-handle file index is reliable on NTFS. ReFS can
            // return colliding low 64 bits. A filesystem with unverified ID
            // semantics remains available through the ordinary preview.
            const REPARSE_POINT: u32 = 0x400;
            if (inspected.file_attributes() | held.metadata().ok()?.file_attributes())
                & REPARSE_POINT
                != 0
            {
                return None;
            }
            let volume = whichdisk::resolve(&canonical).ok()?;
            let reading = volume.volume_identity()?;
            let serial = match reading.identity() {
                whichdisk::VolumeIdentity::Serial32(serial) => serial,
                whichdisk::VolumeIdentity::Serial64(serial) => serial as u32,
                _ => return None,
            };
            if !volume.fs_type().eq_ignore_ascii_case("ntfs")
                || !reading.is_vouched()
                || winapi_util::file::information(&held)
                    .ok()?
                    .volume_serial_number()
                    != u64::from(serial)
            {
                return None;
            }
        }
        let uuid_backed = grant.starts_with("macos:");
        let selected_observed = instance(&held)?;
        let selected_instance = persisted_instance(&held, uuid_backed, selected_observed)?;
        if chosen.canonicalize().ok()? != canonical {
            return None;
        }
        let root = match kind {
            Kind::Capture => return None,
            Kind::Knowledge => selected,
            Kind::Summary => open_child(&selected, SUMMARIES_DIR).ok()?,
        };
        let (source_observed, source_instance) = match kind {
            Kind::Capture => return None,
            Kind::Knowledge => (selected_observed, selected_instance),
            Kind::Summary => {
                let handle = root.try_clone().ok()?.into_std_file();
                let observed = instance(&handle)?;
                (
                    observed,
                    persisted_instance(&handle, uuid_backed, observed)?,
                )
            }
        };
        let explicit_kb = kind == Kind::Knowledge && storage.knowledge_base_dir.is_some();
        let binding = (
            kind,
            &chosen,
            canonical,
            grant,
            explicit_kb,
            selected_instance,
            source_instance,
        );
        Some(Self {
            binding: digest(&serde_json::to_vec(&binding).ok()?),
            root,
            selected_path: chosen,
            excluded,
            uuid_backed,
            opened_instances: (selected_observed, source_observed),
        })
    }

    fn checked_instance(&self, evidence: &ReadEvidence, path: &Path) -> Option<Hash> {
        let expected = evidence.instance?;
        #[cfg(target_os = "macos")]
        if self.uuid_backed {
            let persistent = checked_file(&self.root, path, |file| {
                let (opened, metadata) = file.open_checked()?;
                let handle = opened.into_std();
                if !same_occupant(&evidence.metadata, &metadata)?
                    || instance(&handle) != Some(expected)
                {
                    return Ok(None);
                }
                Ok(persisted_instance(&handle, true, expected))
            })
            .ok()??;
            // The volume observation can take time. Check the name again
            // through the same no-follow reader before accepting the stamp.
            return evidence.still_named(&self.root, path).then_some(persistent);
        }
        let _ = self.uuid_backed;
        evidence.still_named(&self.root, path).then_some(expected)
    }

    fn allows(&self, path: &Path) -> bool {
        !knowledge_path_excluded(&self.root, path, &self.excluded)
    }

    /// Reopen the current selection and compare only the transient identities
    /// already checked for this request. Leave mount discovery outside the lock.
    fn current_root(&self, kind: Kind) -> Option<Dir> {
        let observed = self.selected_path.symlink_metadata().ok()?;
        if !observed.is_dir() {
            return None;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if observed.file_attributes() & 0x400 != 0 {
                return None;
            }
        }
        let selected = Dir::open_ambient_dir(&self.selected_path, ambient_authority()).ok()?;
        if instance(&selected.try_clone().ok()?.into_std_file())? != self.opened_instances.0 {
            return None;
        }
        match kind {
            Kind::Capture => None,
            Kind::Knowledge => Some(selected),
            Kind::Summary => {
                let root = open_child(&selected, SUMMARIES_DIR).ok()?;
                (instance(&root.try_clone().ok()?.into_std_file())? == self.opened_instances.1)
                    .then_some(root)
            }
        }
    }
}

/// Each source rechecks only the authority it uses. In particular an
/// unreadable provider mapping or KB cannot withhold independently owned summaries.
struct Authority {
    revision: String,
    // Outer None means this operation uses no KB rows. Inner None means
    // the API is active or its mode could not be verified.
    knowledge_mode: Option<Option<String>>,
    knowledge: Option<Scope>,
    summaries: Option<Scope>,
    needs_summaries: bool,
}

impl Authority {
    fn capture(config: &ConfigStore, kinds: impl IntoIterator<Item = Kind>) -> Self {
        let mut needs_knowledge = false;
        let mut needs_summaries = false;
        for kind in kinds {
            match kind {
                Kind::Capture => (),
                Kind::Knowledge => needs_knowledge = true,
                Kind::Summary => needs_summaries = true,
            }
        }
        let knowledge_mode = needs_knowledge.then(|| Settings::local_revision(config));
        let knowledge = knowledge_mode.as_ref().and_then(|mode| {
            mode.as_ref()?;
            Scope::open(config, Kind::Knowledge)
        });
        let summaries = needs_summaries
            .then(|| Scope::open(config, Kind::Summary))
            .flatten();
        Self {
            revision: config.revision().into(),
            knowledge_mode,
            knowledge,
            summaries,
            needs_summaries,
        }
    }

    fn scope(&self, kind: Kind) -> Option<&Scope> {
        match kind {
            Kind::Capture => None,
            Kind::Knowledge => self.knowledge.as_ref(),
            Kind::Summary => self.summaries.as_ref(),
        }
    }

    fn current_root(&self, kind: Kind) -> Option<Dir> {
        self.scope(kind)?.current_root(kind)
    }

    fn recheck_folders(&self, config: &ConfigStore) -> Result<()> {
        let roots_match = |kind, enabled: bool| {
            if !enabled {
                return true;
            }
            match (self.scope(kind), Scope::open(config, kind)) {
                (Some(expected), Some(current)) => {
                    expected.binding == current.binding
                        && expected.opened_instances == current.opened_instances
                        && expected.excluded == current.excluded
                }
                (None, None) => true,
                _ => false,
            }
        };
        let local = self.knowledge_mode.as_ref().is_some_and(Option::is_some);
        if local && self.knowledge_mode != Some(Settings::local_revision(config)) {
            return Err(Refusal::Stale);
        }
        if roots_match(Kind::Knowledge, local) && roots_match(Kind::Summary, self.needs_summaries) {
            Ok(())
        } else {
            Err(Refusal::Stale)
        }
    }

    fn fence(&self, config: &ConfigStore, lock: &ConfigLock) -> Result<()> {
        if !lock.still_names_held_file()
            || !config
                .disk_revision_matches_locked(lock, &self.revision)
                .unwrap_or(false)
            || self
                .knowledge_mode
                .as_ref()
                .is_some_and(|mode| mode != &Settings::local_revision(config))
        {
            return Err(Refusal::Stale);
        }
        Ok(())
    }

    fn resolve<T>(
        &self,
        reference: &Reference,
        render: impl FnOnce(super::Document<'_>) -> T,
    ) -> std::result::Result<(T, ReadEvidence), State> {
        let scope = self
            .scope(reference.kind)
            .filter(|scope| scope.binding == reference.scope)
            .ok_or(State::Unavailable)?;
        let path = reference.path();
        if !scope.allows(&path) {
            return Err(State::Unavailable);
        }
        let read = read_checked(&scope.root, &path).map_err(|_| State::Unavailable)?;
        let instance = scope
            .checked_instance(&read.evidence, &path)
            .ok_or(State::Unavailable)?;
        let doc = document(reference.kind, &path, &read.bytes).ok_or(State::Unavailable)?;
        if instance != reference.instance || digest(&read.bytes) != reference.digest {
            return Err(State::Changed);
        }
        Ok((render(doc), read.evidence))
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Reference {
    kind: Kind,
    scope: Hash,
    parts: Vec<String>,
    instance: Hash,
    digest: Hash,
}

impl Reference {
    fn path(&self) -> PathBuf {
        self.parts.iter().collect()
    }

    fn same_slot(&self, other: &Self) -> bool {
        self.kind == other.kind && self.scope == other.scope && self.parts == other.parts
    }
}

fn valid_locator(kind: Kind, parts: &[String]) -> bool {
    if parts.is_empty()
        || parts.len() > MAX_DEPTH
        || (kind == Kind::Summary && parts.len() != 1)
        || parts.iter().map(String::len).sum::<usize>() + parts.len() - 1 > MAX_LOCATOR_BYTES
    {
        return false;
    }
    if !parts.iter().all(|name| {
        !name.starts_with('.')
            && name != "node_modules"
            && !name.contains(['/', '\\', ':', '\0'])
            && Path::new(name)
                .components()
                .eq([Component::Normal(name.as_ref())])
    }) {
        return false;
    }
    let name = parts.last().expect("nonempty locator");
    match kind {
        Kind::Capture => false,
        Kind::Summary => name.ends_with(".summary.md"),
        Kind::Knowledge => Path::new(name)
            .extension()
            .and_then(|part| part.to_str())
            .is_some_and(|ext| {
                ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown")
            }),
    }
}

fn checked_reference(
    authority: &Authority,
    found: &Location,
    read: &CheckedRead,
) -> Option<Reference> {
    let observed = found.instance?;
    if read.evidence.instance != Some(observed) || digest(&read.bytes) != found.digest {
        return None;
    }
    let parts = relative_parts(&found.path)?;
    let scope = authority.scope(found.kind)?;
    if !valid_locator(found.kind, &parts) || !scope.allows(&found.path) {
        return None;
    }
    Some(Reference {
        kind: found.kind,
        scope: scope.binding,
        parts,
        instance: scope.checked_instance(&read.evidence, &found.path)?,
        digest: found.digest,
    })
}

/// Checked file evidence for the editor. Constructing it never takes the config lock.
#[cfg(any(target_os = "macos", test))]
pub(super) struct PinRevision {
    reference: Reference,
    config_revision: String,
    knowledge_revision: String,
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn pin_revision_for_edit(
    config: &ConfigStore,
    location: &Location,
    read: &CheckedRead,
) -> Option<PinRevision> {
    if location.kind != Kind::Knowledge {
        return None;
    }
    let authority = Authority::capture(config, [Kind::Knowledge]);
    Some(PinRevision {
        reference: checked_reference(&authority, location, read)?,
        config_revision: authority.revision,
        knowledge_revision: authority.knowledge_mode.flatten()?,
    })
}

pub(super) struct Proof {
    token: Uuid,
    collection: Collection,
    reference: Reference,
    knowledge_revision: Option<String>,
    pin_generation: Option<String>,
    expires: Instant,
    receipt: Option<String>,
}

impl Proof {
    pub(super) fn for_preview(
        config: &ConfigStore,
        profile: Hash,
        found: &Location,
        read: &CheckedRead,
    ) -> Option<Self> {
        let authority = Authority::capture(config, [found.kind]);
        let reference = checked_reference(&authority, found, read)?;
        authority.recheck_folders(config).ok()?;
        let lock = config.lock_for_read().ok()?;
        if !lock.still_names_held_file() {
            return None;
        }
        authority.fence(config, &lock).ok()?;
        Some(Self {
            token: Uuid::new_v4(),
            collection: Collection::Shortlist(profile),
            reference,
            knowledge_revision: authority.knowledge_mode.flatten(),
            pin_generation: None,
            expires: Instant::now() + PROOF_LIFETIME,
            receipt: None,
        })
    }

    pub(super) fn for_view(&self, config: &ConfigStore, view_id: String) -> Option<Self> {
        let Collection::Shortlist(profile) = &self.collection else {
            return None;
        };
        let (lock, mut store) = locked_store(config, StoreKind::WorkspaceViewPins).ok()?;
        let generation = match &store.contents.generation {
            Some(generation) => generation.clone(),
            None => {
                // Existing stores can gain a generation without changing their pins.
                let generation = Uuid::new_v4().to_string();
                store.contents.generation = Some(generation.clone());
                store.publish(&lock, || true).ok()?;
                generation
            }
        };
        Some(Self {
            token: Uuid::new_v4(),
            collection: Collection::View(ViewKey {
                profile: *profile,
                view_id,
            }),
            reference: self.reference.clone(),
            knowledge_revision: self.knowledge_revision.clone(),
            pin_generation: Some(generation),
            expires: self.expires,
            receipt: None,
        })
    }

    pub(super) fn token(&self) -> String {
        self.token.to_string()
    }

    fn live(&self) -> bool {
        Instant::now() < self.expires
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Row {
    id: String,
    reference: Reference,
}

impl Row {
    fn entry(
        &self,
        result: std::result::Result<(String, Hash), State>,
        store: StoreKind,
    ) -> WorkspaceShortlistEntry {
        match result {
            Ok((title, instance)) => {
                let reference = &self.reference;
                let scoped = store == StoreKind::WorkspaceViewPins;
                WorkspaceShortlistEntry {
                    id: self.id.clone(),
                    state: State::Ready,
                    title: Some(title),
                    kind: Some(reference.kind),
                    document_key: scoped
                        .then(|| {
                            document_key(
                                reference.kind,
                                &reference.parts,
                                instance,
                                reference.digest,
                            )
                        })
                        .flatten(),
                    location: scoped.then(|| plain_line(&reference.path().to_string_lossy(), 1024)),
                }
            }
            Err(state) => redacted(self.id.clone(), state),
        }
    }
}

fn redacted(id: String, state: State) -> WorkspaceShortlistEntry {
    WorkspaceShortlistEntry {
        id,
        state,
        title: None,
        kind: None,
        document_key: None,
        location: None,
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    key: Collection,
    rows: Vec<Row>,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum StoreKind {
    WorkspaceShortlist,
    WorkspaceViewPins,
}

impl StoreKind {
    fn for_view(scoped: bool) -> Self {
        if scoped {
            Self::WorkspaceViewPins
        } else {
            Self::WorkspaceShortlist
        }
    }

    fn filename(self) -> &'static str {
        match self {
            Self::WorkspaceShortlist => STORE,
            Self::WorkspaceViewPins => VIEW_STORE,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Contents {
    kind: StoreKind,
    format: u32,
    #[serde(
        default,
        deserialize_with = "read_generation",
        skip_serializing_if = "Option::is_none"
    )]
    generation: Option<String>,
    profiles: Vec<Profile>,
}

fn read_generation<'de, D: serde::Deserializer<'de>>(
    value: D,
) -> std::result::Result<Option<String>, D::Error> {
    let value = String::deserialize(value)?;
    if !valid_uuid(&value) {
        return Err(serde::de::Error::custom("invalid View pin generation"));
    }
    Ok(Some(value))
}

impl Contents {
    fn empty(kind: StoreKind) -> Self {
        Self {
            kind,
            format: FORMAT,
            generation: None,
            profiles: Vec::new(),
        }
    }

    fn valid(&self, expected: StoreKind) -> bool {
        if self.kind != expected
            || self.format != FORMAT
            || (expected == StoreKind::WorkspaceShortlist && self.generation.is_some())
            || self.total() > MAX_TOTAL
        {
            return false;
        }
        self.profiles.iter().enumerate().all(|(i, profile)| {
            !profile.rows.is_empty()
                && profile.rows.len() <= MAX_ITEMS
                && profile.key.kind() == expected
                && profile.key.valid()
                && !self.profiles[..i]
                    .iter()
                    .any(|other| other.key == profile.key)
                && profile.rows.iter().enumerate().all(|(i, row)| {
                    valid_uuid(&row.id)
                        && valid_locator(row.reference.kind, &row.reference.parts)
                        && !profile.rows[..i].iter().any(|other| {
                            other.id == row.id || other.reference.same_slot(&row.reference)
                        })
                })
        })
    }

    fn total(&self) -> usize {
        self.profiles.iter().map(|profile| profile.rows.len()).sum()
    }

    fn rows(&self, key: &Collection) -> &[Row] {
        self.profiles
            .iter()
            .find(|profile| &profile.key == key)
            .map_or(&[], |profile| &profile.rows)
    }

    // The caller holds the process-shared lock. A new locator is bounded in
    // both dimensions; replacing a slot works at capacity.
    fn keep(&mut self, key: &Collection, reference: &Reference) -> Result<(String, bool)> {
        let rows = self.rows(key);
        let previous = rows
            .iter()
            .position(|row| row.reference.same_slot(reference));
        if let Some(row) = previous.map(|index| &rows[index]) {
            if row.reference == *reference {
                return Ok((row.id.clone(), false));
            }
        } else if rows.len() == MAX_ITEMS || self.total() == MAX_TOTAL {
            return Err(Refusal::Full);
        }
        let position = self.profiles.iter().position(|profile| &profile.key == key);
        let profile = match position {
            Some(index) => &mut self.profiles[index],
            None => {
                self.profiles.push(Profile {
                    key: key.clone(),
                    rows: Vec::new(),
                });
                self.profiles.last_mut().expect("inserted profile")
            }
        };
        if let Some(index) = previous {
            profile.rows.remove(index);
        }
        let id = Uuid::new_v4().to_string();
        profile.rows.insert(
            0,
            Row {
                id: id.clone(),
                reference: reference.clone(),
            },
        );
        Ok((id, true))
    }

    fn remove(&mut self, key: &Collection, id: &str) -> bool {
        let Some(index) = self.profiles.iter().position(|profile| &profile.key == key) else {
            return false;
        };
        let rows = &mut self.profiles[index].rows;
        let Some(row) = rows.iter().position(|row| row.id == id) else {
            return false;
        };
        rows.remove(row);
        if rows.is_empty() {
            self.profiles.remove(index);
        }
        true
    }

    fn clear(&mut self, key: &Collection) {
        self.profiles.retain(|profile| &profile.key != key);
        // A timed-out Pin can be pending even when the collection is empty.
        self.generation = Some(Uuid::new_v4().to_string());
    }

    #[cfg(any(target_os = "macos", test))]
    fn advance_pins(&mut self, profile: Hash, prior: &Reference, next: &Reference) -> bool {
        let mut changed = false;
        for collection in &mut self.profiles {
            if matches!(&collection.key, Collection::View(key) if key.profile == profile) {
                for row in &mut collection.rows {
                    if &row.reference == prior {
                        row.reference = next.clone();
                        changed = true;
                    }
                }
            }
        }
        changed
    }
}

struct Store {
    dir: Dir,
    original: Option<StoreVersion>,
    contents: Contents,
}

#[derive(PartialEq, Eq)]
struct StoreVersion {
    instance: Option<Hash>,
    digest: Hash,
}

impl Store {
    fn read(dir: &Dir, name: &str) -> AnyResult<Option<(Vec<u8>, StoreVersion)>> {
        let file = match Occupant::inspect(dir, name.into())? {
            Inspection::Absent => return Ok(None),
            Inspection::Present(file) if file.reservation() <= MAX_STORE_BYTES + 1 => file,
            _ => anyhow::bail!("invalid Workspace reference store"),
        };
        let (bytes, opened, metadata) = file.read_opened()?;
        #[cfg(unix)]
        {
            use cap_std::fs::MetadataExt;
            ensure!(
                metadata.mode() & 0o077 == 0
                    && metadata.uid() == rustix::process::geteuid().as_raw(),
                "Workspace reference store is not private"
            );
        }
        #[cfg(windows)]
        let _ = metadata;
        let version = StoreVersion {
            instance: instance(&opened.into_std()),
            digest: digest(&bytes),
        };
        Ok(Some((bytes, version)))
    }

    fn load(config: &ConfigStore, kind: StoreKind) -> AnyResult<Self> {
        let dir = Dir::open_ambient_dir(config.dir()?, ambient_authority())?;
        let (contents, original) = match Self::read(&dir, kind.filename())? {
            Some((bytes, version)) => (serde_json::from_slice(&bytes)?, Some(version)),
            None => (Contents::empty(kind), None),
        };
        ensure!(contents.valid(kind), "invalid Workspace reference store");
        Ok(Self {
            dir,
            original,
            contents,
        })
    }

    /// Return false if the publication fence refuses the staged update.
    fn publish(self, lock: &ConfigLock, current: impl FnOnce() -> bool) -> AnyResult<bool> {
        let name = self.contents.kind.filename();
        let bytes = serde_json::to_vec(&self.contents)?;
        ensure!(
            bytes.len() as u64 <= MAX_STORE_BYTES,
            "Workspace reference store is too large"
        );
        // Reuse the config startup sweep for staging files left by a killed host.
        let temporary = format!(".config-{}.tmp", Uuid::new_v4());
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = self.dir.open_with(&temporary, &options)?;
        let cleanup = TempFileCleanup::new(&self.dir, &temporary);
        let staged = file.write_all(&bytes).and_then(|()| file.sync_all());
        drop(file);
        staged?;
        ensure!(
            lock.still_names_held_file(),
            "Workspace reference lock changed"
        );
        ensure!(
            Self::read(&self.dir, name)?.map(|(_, version)| version) == self.original,
            "Workspace reference store changed"
        );
        if !current() {
            return Ok(false);
        }
        if self.original.is_some() {
            crate::fsutil::rename_in_dir(&self.dir, Path::new(&temporary), Path::new(name))?;
        } else {
            self.dir.hard_link(&temporary, &self.dir, name)?;
        }
        drop(cleanup);
        if sync_directory(&self.dir).is_err() {
            tracing::warn!("Workspace references published but directory sync failed");
        }
        Ok(true)
    }
}

fn locked_store(config: &ConfigStore, kind: StoreKind) -> Result<(ConfigLock, Store)> {
    let lock = config.lock_for_read().map_err(|_| Refusal::Store)?;
    if !lock.still_names_held_file() {
        return Err(Refusal::Store);
    }
    let store = Store::load(config, kind).map_err(|_| Refusal::Store)?;
    Ok((lock, store))
}

fn snapshot(config: &ConfigStore, key: &Collection) -> Result<Vec<Row>> {
    let (_lock, store) = locked_store(config, key.kind())?;
    Ok(store.contents.rows(key).to_vec())
}

fn read_fence<T>(
    config: &ConfigStore,
    key: &Collection,
    authority: &Authority,
    expected: &[Row],
    before_lock: impl FnOnce(),
    ready: impl FnOnce() -> T,
) -> Result<T> {
    authority.recheck_folders(config)?;
    before_lock();
    let (lock, store) = locked_store(config, key.kind())?;
    if store.contents.rows(key) != expected {
        return Err(Refusal::Stale);
    }
    authority.fence(config, &lock)?;
    Ok(ready())
}

/// Recheck a ready row using only metadata. Leave stale or previously
/// unavailable rows redacted and let the next read classify their revision.
fn recheck_ready<T>(
    resolved: std::result::Result<(T, ReadEvidence), State>,
    root: Option<&Dir>,
    reference: &Reference,
) -> std::result::Result<(T, Hash), State> {
    let (value, evidence) = resolved?;
    let root = root.ok_or(State::Unavailable)?;
    let instance = evidence.instance.ok_or(State::Unavailable)?;
    evidence
        .still_named(root, &reference.path())
        .then_some((value, instance))
        .ok_or(State::Unavailable)
}

/// Advance only this profile's exact prior pins after a verified document save.
/// The editor releases its publication lock before calling here.
/// An already current or empty pin set needs no publication.
#[cfg(any(target_os = "macos", test))]
pub(super) fn advance_pins_after_edit(
    config: &mut ConfigStore,
    profile_key: &str,
    prior: &PinRevision,
    next: &PinRevision,
) -> bool {
    let Some(profile) = profile_digest(profile_key) else {
        return false;
    };
    if !prior.reference.same_slot(&next.reference)
        || prior.reference == next.reference
        || prior.config_revision != next.config_revision
        || prior.knowledge_revision != next.knowledge_revision
        || !refresh_config(config)
    {
        return false;
    }
    let authority = Authority::capture(config, [Kind::Knowledge]);
    if authority.revision != next.config_revision
        || authority.knowledge_mode.as_ref().and_then(Option::as_ref)
            != Some(&next.knowledge_revision)
    {
        return false;
    }
    let Ok(((), evidence)) = authority.resolve(&next.reference, |_| ()) else {
        return false;
    };
    if authority.recheck_folders(config).is_err() {
        return false;
    }
    let Ok((lock, mut store)) = locked_store(config, StoreKind::WorkspaceViewPins) else {
        return false;
    };
    if !store
        .contents
        .advance_pins(profile, &prior.reference, &next.reference)
    {
        return true;
    }
    let path = next.reference.path();
    store
        .publish(&lock, || {
            authority.fence(config, &lock).is_ok()
                && authority
                    .current_root(Kind::Knowledge)
                    .is_some_and(|root| evidence.still_named(&root, &path))
        })
        .unwrap_or(false)
}

impl Workspace {
    pub(in crate::native) fn keep(
        &mut self,
        config: &mut ConfigStore,
        request: KeepWorkspaceDocumentRequest,
    ) -> Response {
        self.keep_with(config, request, || {})
    }

    fn keep_with(
        &mut self,
        config: &mut ConfigStore,
        request: KeepWorkspaceDocumentRequest,
        before_lock: impl FnOnce(),
    ) -> Response {
        let request_id = request.request_id;
        let kind = StoreKind::for_view(request.view_id.is_some());
        let kept = (|| -> Result<_> {
            let key = entry_request(
                &request.profile_key,
                request.view_id.as_deref(),
                &request.keep_token,
            )?;
            let proof = match kind {
                StoreKind::WorkspaceShortlist => &mut self.proof,
                StoreKind::WorkspaceViewPins => &mut self.pin_proof,
            }
            .as_mut()
            .filter(|proof| {
                proof.collection == key && proof.token() == request.keep_token && proof.live()
            })
            .ok_or(Refusal::Stale)?;
            if let Some(receipt) = &proof.receipt {
                if kind == StoreKind::WorkspaceViewPins {
                    let (_lock, store) = locked_store(config, kind)?;
                    if store.contents.generation != proof.pin_generation {
                        return Err(Refusal::Stale);
                    }
                }
                return Ok(receipt.clone());
            }
            refresh_config(config);
            let authority = Authority::capture(config, [proof.reference.kind]);
            if authority.knowledge_mode.as_ref().and_then(Option::as_ref)
                != proof.knowledge_revision.as_ref()
            {
                return Err(Refusal::Stale);
            }
            let ((), evidence) = authority
                .resolve(&proof.reference, |_| ())
                .map_err(|_| Refusal::Stale)?;
            authority.recheck_folders(config)?;
            let source = proof.reference.kind;
            let scope = authority.scope(source).ok_or(Refusal::Stale)?;
            let path = proof.reference.path();
            before_lock();
            let (lock, mut store) = locked_store(config, kind)?;
            if store.contents.generation != proof.pin_generation {
                return Err(Refusal::Stale);
            }
            // Compare the checked handle evidence after the wait, right at
            // publication. The full digest was verified outside the lock.
            let current = || {
                authority.fence(config, &lock).is_ok()
                    && proof.live()
                    && scope
                        .current_root(source)
                        .is_some_and(|root| evidence.still_named(&root, &path))
            };
            let (id, changed) = store.contents.keep(&key, &proof.reference)?;
            let confirmed = if changed {
                store.publish(&lock, current).map_err(|_| Refusal::Store)?
            } else {
                current()
            };
            if !confirmed {
                return Err(Refusal::Stale);
            }
            proof.receipt = Some(id.clone());
            Ok(id)
        })();
        match kept {
            Ok(id) => Response::WorkspaceDocumentKept(WorkspaceDocumentKept {
                protocol_version: PROTOCOL_VERSION,
                request_id,
                id,
            }),
            Err(refusal) => refusal.response(&request_id, kind),
        }
    }

    pub(in crate::native) fn list(
        config: &mut ConfigStore,
        request: ListWorkspaceShortlistRequest,
    ) -> Response {
        Self::list_with(config, request, || {})
    }

    pub(super) fn list_with(
        config: &mut ConfigStore,
        request: ListWorkspaceShortlistRequest,
        before_lock: impl FnOnce(),
    ) -> Response {
        let request_id = request.request_id;
        let kind = StoreKind::for_view(request.view_id.is_some());
        let listed = (|| -> Result<_> {
            let key = collection(&request.profile_key, request.view_id.as_deref())?;
            let rows = snapshot(config, &key)?;
            if rows.is_empty() {
                return Ok(Vec::new());
            }
            refresh_config(config);
            let authority = Authority::capture(config, rows.iter().map(|row| row.reference.kind));
            let resolved: Vec<_> = rows
                .iter()
                .map(|row| authority.resolve(&row.reference, |doc| doc.title))
                .collect();
            read_fence(config, &key, &authority, &rows, before_lock, || {
                let knowledge = authority.current_root(Kind::Knowledge);
                let summaries = authority.current_root(Kind::Summary);
                rows.iter()
                    .zip(resolved)
                    .map(|(row, resolved)| {
                        let root = match row.reference.kind {
                            Kind::Knowledge => knowledge.as_ref(),
                            Kind::Summary => summaries.as_ref(),
                            Kind::Capture => None,
                        };
                        row.entry(recheck_ready(resolved, root, &row.reference), kind)
                    })
                    .collect()
            })
        })();
        match listed {
            Ok(items) => Response::WorkspaceShortlist(WorkspaceShortlist {
                protocol_version: PROTOCOL_VERSION,
                request_id,
                items,
            }),
            Err(refusal) => refusal.response(&request_id, kind),
        }
    }

    pub(in crate::native) fn open(
        config: &mut ConfigStore,
        request: OpenWorkspaceShortlistItemRequest,
    ) -> Response {
        Self::open_with(config, request, || {})
    }

    pub(super) fn open_with(
        config: &mut ConfigStore,
        request: OpenWorkspaceShortlistItemRequest,
        before_lock: impl FnOnce(),
    ) -> Response {
        let request_id = request.request_id;
        let kind = StoreKind::for_view(request.view_id.is_some());
        let opened = (|| -> Result<_> {
            let key = entry_request(
                &request.profile_key,
                request.view_id.as_deref(),
                &request.id,
            )?;
            let rows = snapshot(config, &key)?;
            let Some(row) = rows.iter().find(|row| row.id == request.id) else {
                return Ok((redacted(request.id, State::Unavailable), None, None, false));
            };
            refresh_config(config);
            let authority = Authority::capture(config, [row.reference.kind]);
            let result = authority.resolve(&row.reference, |doc| {
                let (body, truncated) = preview_body(doc.body);
                (doc.title, body.to_owned(), doc.source_url, truncated)
            });
            read_fence(config, &key, &authority, &rows, before_lock, || {
                let root = authority.current_root(row.reference.kind);
                match recheck_ready(result, root.as_ref(), &row.reference) {
                    Ok(((title, body, url, truncated), instance)) => (
                        row.entry(Ok((title, instance)), kind),
                        Some(body),
                        url,
                        truncated,
                    ),
                    Err(state) => (row.entry(Err(state), kind), None, None, false),
                }
            })
        })();
        match opened {
            Ok((entry, body, source_url, truncated)) => {
                Response::WorkspaceShortlistDocument(WorkspaceShortlistDocument {
                    protocol_version: PROTOCOL_VERSION,
                    request_id,
                    entry,
                    body,
                    source_url,
                    truncated,
                })
            }
            Err(refusal) => refusal.response(&request_id, kind),
        }
    }

    pub(in crate::native) fn remove(
        config: &ConfigStore,
        request: RemoveWorkspaceShortlistItemRequest,
    ) -> Response {
        let request_id = request.request_id;
        let kind = StoreKind::for_view(request.view_id.is_some());
        let removed = (|| -> Result<_> {
            let key = entry_request(
                &request.profile_key,
                request.view_id.as_deref(),
                &request.id,
            )?;
            let (lock, mut store) = locked_store(config, kind)?;
            if store.contents.remove(&key, &request.id) {
                store.publish(&lock, || true).map_err(|_| Refusal::Store)?;
            }
            Ok(())
        })();
        match removed {
            Ok(()) => Response::WorkspaceShortlistRemoved(WorkspaceShortlistRemoved {
                protocol_version: PROTOCOL_VERSION,
                request_id,
                id: request.id,
            }),
            Err(refusal) => refusal.response(&request_id, kind),
        }
    }

    pub(in crate::native) fn clear_view_pins(
        config: &ConfigStore,
        request: ClearWorkspaceViewPinsRequest,
    ) -> Response {
        let kind = StoreKind::WorkspaceViewPins;
        let cleared = (|| -> Result<()> {
            let key = collection(&request.profile_key, Some(&request.view_id))?;
            let (lock, mut store) = locked_store(config, kind)?;
            store.contents.clear(&key);
            store.publish(&lock, || true).map_err(|_| Refusal::Store)?;
            Ok(())
        })();
        match cleared {
            Ok(()) => Response::WorkspaceViewPinsCleared(WorkspaceViewPinsCleared {
                protocol_version: PROTOCOL_VERSION,
                request_id: request.request_id,
                view_id: request.view_id,
            }),
            Err(refusal) => refusal.response(&request.request_id, kind),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clearing_an_empty_view_fences_pending_pins_and_allows_a_fresh_preview() {
        const VIEW: &str = "00000000-0000-4000-8000-000000000001";
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path();
        let mut config = super::super::tests::selected_at(root.join("config.toml"), root, None);
        std::fs::write(root.join("fixture.md"), "# Fixture").unwrap();
        let profile_key = "a".repeat(64);
        let profile = profile_digest(&profile_key).unwrap();
        let (dir, _) = super::super::Roots::open_knowledge(&config).unwrap();
        let path = PathBuf::from("fixture.md");
        let read = read_checked(&dir, &path).unwrap();
        let location = Location {
            kind: Kind::Knowledge,
            path,
            digest: digest(&read.bytes),
            instance: read.evidence.instance,
        };
        let global = Proof::for_preview(&config, profile, &location, &read).unwrap();
        let scoped = global.for_view(&config, VIEW.into()).unwrap();
        let request = |proof: &Proof, view_id: Option<&str>| KeepWorkspaceDocumentRequest {
            protocol_version: PROTOCOL_VERSION,
            request_id: "pin-fixture".into(),
            profile_key: profile_key.clone(),
            keep_token: proof.token(),
            view_id: view_id.map(str::to_owned),
        };
        let delayed = request(&scoped, Some(VIEW));
        let keep = request(&global, None);
        let mut workspace = Workspace {
            proof: Some(global),
            pin_proof: Some(scoped),
            ..Workspace::default()
        };
        let other_port = ConfigStore::load_from(root.join("config.toml"));
        let clear = || {
            assert!(matches!(
                Workspace::clear_view_pins(
                    &other_port,
                    ClearWorkspaceViewPinsRequest {
                        protocol_version: PROTOCOL_VERSION,
                        request_id: "clear-fixture".into(),
                        profile_key: profile_key.clone(),
                        view_id: VIEW.into(),
                    }
                ),
                Response::WorkspaceViewPinsCleared(_)
            ));
        };
        let key = collection(&profile_key, Some(VIEW)).unwrap();
        assert!(snapshot(&config, &key).unwrap().is_empty());
        assert!(matches!(
            workspace.keep_with(&mut config, delayed, clear),
            Response::Error(error) if error.code == ErrorCode::Conflict
        ));
        assert!(snapshot(&config, &key).unwrap().is_empty());
        assert!(matches!(
            workspace.keep(&mut config, keep),
            Response::WorkspaceDocumentKept(_)
        ));
        let legacy = std::fs::read(root.join(STORE)).unwrap();

        let fresh = Proof::for_preview(&config, profile, &location, &read)
            .unwrap()
            .for_view(&config, VIEW.into())
            .unwrap();
        let pin = request(&fresh, Some(VIEW));
        workspace.pin_proof = Some(fresh);
        assert!(matches!(
            workspace.keep(&mut config, pin.clone()),
            Response::WorkspaceDocumentKept(_)
        ));
        assert_eq!(snapshot(&config, &key).unwrap().len(), 1);
        clear();
        assert!(
            matches!(workspace.keep(&mut config, pin), Response::Error(error) if error.code == ErrorCode::Conflict)
        );
        assert!(snapshot(&config, &key).unwrap().is_empty());
        assert_eq!(std::fs::read(root.join(STORE)).unwrap(), legacy);
    }

    #[test]
    fn keep_refuses_a_document_edited_or_replaced_before_publication() {
        use std::fs::{self, FileTimes};
        use std::time::UNIX_EPOCH;

        use brauser_protocol::StorageConfig;

        let fixture = tempfile::tempdir().unwrap();
        let library = fixture.path().join("library");
        fs::create_dir(&library).unwrap();
        let mut config = ConfigStore::for_test(fixture.path().join("config.toml"));
        let mut settings = crate::config::empty_config();
        settings.storage = Some(StorageConfig {
            root: library.to_str().unwrap().into(),
            profile: "neutral".into(),
            log_dir: "logs".into(),
            pages_dir: "notes".into(),
            later_dir: "later".into(),
            artifacts_dir: "artifacts".into(),
            summaries_dir: Some(SUMMARIES_DIR.into()),
            knowledge_base_dir: None,
        });
        let grant = crate::vault::selected_root_identity(&library).unwrap();
        assert!(
            config
                .update_with_grants(settings, "missing", Some(&grant), None, None)
                .unwrap()
                .is_some()
        );

        let key = "a".repeat(64);
        let profile = profile_digest(&key).unwrap();
        let membership = Collection::Shortlist(profile);
        let candidate = |config: &ConfigStore, name: &str| {
            let scope = Scope::open(config, Kind::Knowledge).unwrap();
            let path = PathBuf::from(name);
            let read = read_checked(&scope.root, &path).unwrap();
            let found = Location {
                kind: Kind::Knowledge,
                path,
                digest: digest(&read.bytes),
                instance: read.evidence.instance,
            };
            let proof = Proof::for_preview(config, profile, &found, &read).unwrap();
            let request = KeepWorkspaceDocumentRequest {
                protocol_version: PROTOCOL_VERSION,
                request_id: "fixture".into(),
                profile_key: key.clone(),
                keep_token: proof.token(),
                view_id: None,
            };
            (
                Workspace {
                    proof: Some(proof),
                    ..Workspace::default()
                },
                request,
            )
        };

        for name in ["edited.md", "replaced.md", "duplicate.md"]
            .into_iter()
            // Windows protects the held directory from renames.
            .chain(cfg!(unix).then_some("root.md"))
        {
            let path = library.join(name);
            fs::write(&path, "# Initial").unwrap();
            if name == "duplicate.md" {
                let (mut workspace, request) = candidate(&config, name);
                assert!(matches!(
                    workspace.keep(&mut config, request),
                    Response::WorkspaceDocumentKept(_)
                ));
            }
            let (mut workspace, request) = candidate(&config, name);
            let expected_rows = snapshot(&config, &membership).unwrap().len();
            let competing_lock = config.lock_for_read().unwrap();
            let mut validated = false;
            let response = workspace.keep_with(&mut config, request, || {
                // Initial validation has finished. Change the source before
                // the competing lock lets this Keep reach its commit fence.
                validated = true;
                match name {
                    "replaced.md" => {
                        fs::rename(&path, library.join("original.md")).unwrap();
                        fs::write(&path, "# Initial").unwrap();
                    }
                    #[cfg(unix)]
                    "root.md" => {
                        fs::rename(&library, fixture.path().join("old-library")).unwrap();
                        fs::create_dir(&library).unwrap();
                        fs::write(&path, "# Initial").unwrap();
                    }
                    _ => {
                        fs::write(&path, "# Updated").unwrap();
                        File::options()
                            .write(true)
                            .open(&path)
                            .unwrap()
                            .set_times(
                                FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(2)),
                            )
                            .unwrap();
                    }
                }
                drop(competing_lock);
            });
            assert!(validated, "{name}: Keep did not finish initial validation");
            assert!(
                matches!(response, Response::Error(ref error) if error.code == ErrorCode::Conflict),
                "{name}: {response:?}"
            );
            assert!(workspace.proof.unwrap().receipt.is_none());
            assert_eq!(snapshot(&config, &membership).unwrap().len(), expected_rows);
        }
    }

    #[cfg(unix)]
    #[test]
    fn uuid_backed_shortlist_instance_survives_device_renumbering() {
        use std::time::UNIX_EPOCH;

        let born = UNIX_EPOCH + Duration::new(1000, 17);
        let volume = Some([0x42; 16]);
        let kept = unix_instance(7, 41, born, volume).unwrap();

        assert_eq!(unix_instance(19, 41, born, volume), Some(kept));
        assert_ne!(unix_instance(19, 41, born, Some([0x62; 16])), Some(kept));
        assert_ne!(unix_instance(19, 42, born, volume), Some(kept));
        assert_ne!(
            unix_instance(19, 41, born + Duration::from_nanos(1), volume),
            Some(kept)
        );
        assert_ne!(unix_instance(19, 41, born, None), Some(kept));
        assert_ne!(
            unix_instance(7, 41, born, None),
            unix_instance(19, 41, born, None),
            "an exact Unix identity must still check the current device"
        );
    }

    #[test]
    fn bounded_membership_allows_duplicates_and_revision_replacement_at_capacity() {
        let reference = |n| Reference {
            kind: Kind::Knowledge,
            scope: [1; 32],
            parts: vec![format!("fixture-{n}.md")],
            instance: [2; 32],
            digest: [3; 32],
        };
        for kind in [StoreKind::WorkspaceShortlist, StoreKind::WorkspaceViewPins] {
            let collection = |n: u8| match kind {
                StoreKind::WorkspaceShortlist => Collection::Shortlist([n; 32]),
                StoreKind::WorkspaceViewPins => Collection::View(ViewKey {
                    profile: [0; 32],
                    view_id: format!("00000000-0000-4000-8000-{n:012}"),
                }),
            };
            let mut contents = Contents::empty(kind);
            for n in 0..MAX_TOTAL {
                let key = collection((n / MAX_ITEMS) as u8);
                assert!(matches!(contents.keep(&key, &reference(n)), Ok((_, true))));
            }
            assert!(contents.valid(kind));
            assert_eq!(contents.total(), MAX_TOTAL);
            let key = collection(0);
            let first = contents.rows(&key).last().unwrap().id.clone();
            assert!(matches!(contents.keep(&key, &reference(0)), Ok((id, false)) if id == first));
            assert!(matches!(
                contents.keep(&key, &reference(MAX_TOTAL)),
                Err(Refusal::Full)
            ));
            assert!(matches!(
                contents.keep(&collection(99), &reference(MAX_TOTAL)),
                Err(Refusal::Full)
            ));
            let fresh = Reference {
                digest: [4; 32],
                ..reference(0)
            };
            assert!(matches!(contents.keep(&key, &fresh), Ok((id, true)) if id != first));
            assert!(!contents.remove(&key, &first));
            assert_eq!(contents.total(), MAX_TOTAL);
            assert!(contents.valid(kind));
        }
    }
}
