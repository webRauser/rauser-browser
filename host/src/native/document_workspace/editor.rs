//! Native consent, checked revisions and explicit saves for Workspace Markdown.

use brauser_protocol::{
    BeginWorkspaceEditRequest, CancelWorkspaceEditRequest, CheckWorkspaceEditRequest, ErrorCode,
    PROTOCOL_VERSION, Response, SaveWorkspaceEditRequest, WorkspaceEditCanceled,
    WorkspaceEditState, WorkspaceEditStatus,
};

use super::{CheckedRead, ConfigStore, Dir, Location, Scan, Workspace, error};

#[derive(Default)]
pub(super) struct EditState {
    #[cfg(target_os = "macos")]
    preview: Option<apfs::Preview>,
    #[cfg(target_os = "macos")]
    session: Option<apfs::Session>,
}

impl EditState {
    pub(super) fn preview(
        &mut self,
        config: &ConfigStore,
        scan: &Scan,
        index: u32,
        root: &Dir,
        location: &Location,
        read: &CheckedRead,
    ) -> Option<bool> {
        #[cfg(target_os = "macos")]
        {
            self.preview = apfs::Preview::capture(config, scan, index, root, location, read);
            self.preview.as_ref().map(|_| true)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (config, scan, index, root, location, read);
            None
        }
    }
}

impl Workspace {
    pub(in crate::native) fn begin_edit(
        &mut self,
        config: &mut ConfigStore,
        value: BeginWorkspaceEditRequest,
    ) -> Response {
        #[cfg(target_os = "macos")]
        {
            apfs::begin(self, config, value)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = config;
            edit_unavailable(&value.request_id)
        }
    }

    pub(in crate::native) fn save_edit(
        &mut self,
        config: &mut ConfigStore,
        value: SaveWorkspaceEditRequest,
    ) -> Response {
        #[cfg(target_os = "macos")]
        {
            apfs::save(self, config, value)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = config;
            edit_unavailable(&value.request_id)
        }
    }

    pub(in crate::native) fn check_edit(
        &mut self,
        config: &mut ConfigStore,
        value: CheckWorkspaceEditRequest,
    ) -> Response {
        #[cfg(target_os = "macos")]
        {
            apfs::check(self, config, value)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = config;
            Response::WorkspaceEditStatus(edit_status(
                value.request_id,
                WorkspaceEditState::Unavailable,
            ))
        }
    }

    pub(in crate::native) fn cancel_edit(&mut self, value: CancelWorkspaceEditRequest) -> Response {
        #[cfg(target_os = "macos")]
        if self
            .edit
            .session
            .as_ref()
            .is_some_and(|session| session.matches(&value.edit_token))
        {
            self.edit.session = None;
        }
        Response::WorkspaceEditCanceled(WorkspaceEditCanceled {
            protocol_version: PROTOCOL_VERSION,
            request_id: value.request_id,
        })
    }
}

fn edit_unavailable(id: &str) -> Response {
    error(
        id,
        ErrorCode::ServiceUnavailable,
        "This Markdown file is unavailable for editing.",
    )
}

fn edit_status(request_id: String, state: WorkspaceEditState) -> WorkspaceEditStatus {
    WorkspaceEditStatus {
        protocol_version: PROTOCOL_VERSION,
        request_id,
        state,
        revision: None,
        text: None,
        result: None,
    }
}

#[cfg(target_os = "macos")]
mod apfs {
    use std::ffi::OsStr;
    use std::io::{self, Write};
    use std::os::fd::AsFd;
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Component, Path, PathBuf};
    use std::time::{Duration, Instant};

    use anyhow::{Context, Result, ensure};
    use brauser_protocol::{WorkspaceEditOpened, WorkspaceEditOutcome, WorkspaceEditSaved};
    use cap_std::fs::{DirBuilder, DirBuilderExt, File, OpenOptions, OpenOptionsExt};
    use rustix::fs::{
        CloneFlags, OFlags, RenameFlags, fclonefileat, fgetxattr, fgetxattr_query, flistxattr,
        flistxattr_query, fstat, fstatfs, renameat_with,
    };
    use sha2::{Digest, Sha256};
    use uuid::Uuid;

    use super::*;
    use crate::config::ConfigLock;
    use crate::frame::MAX_OUTBOUND_BYTES;
    use crate::knowledge_search::Settings;
    use crate::vault::stash_search::{Inspection, Occupant, same_occupant};
    use crate::vault::sync_directory;

    use super::super::{
        Kind, MAX_DEPTH, Roots, digest, document, is_markdown, knowledge_exclusions,
        knowledge_path_excluded, open_child, preview_body, refresh_config, relative_dir, shortlist,
        strip_prefix,
    };

    const FILE_LIMIT: usize = 256 * 1024;
    const SESSION_LIFETIME: Duration = Duration::from_secs(30 * 60);
    const RECOVERY_FILE: &str = "previous.md";
    const RECOVERY_LIMIT: usize = 1024;
    // Darwin's sys/stdio.h. Rustix passes this flag through to renameatx_np.
    const RENAME_NOFOLLOW_ANY: RenameFlags = RenameFlags::from_bits_retain(0x10);
    const MNT_LOCAL: u32 = 0x0000_1000;
    const MNT_RDONLY: u32 = 0x0000_0001;

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    struct Format {
        bom: bool,
        crlf: bool,
    }

    impl Format {
        fn parse(bytes: &[u8]) -> Option<(Self, String)> {
            if bytes.len() > FILE_LIMIT || bytes.contains(&0) {
                return None;
            }
            let raw = std::str::from_utf8(bytes).ok()?;
            let (bom, raw) = raw
                .strip_prefix('\u{feff}')
                .map_or((false, raw), |raw| (true, raw));
            let crlf = raw.contains('\r');
            let text = if crlf {
                let mut lines = raw.split_inclusive('\n').peekable();
                while let Some(line) = lines.next() {
                    let content = match line.strip_suffix("\r\n") {
                        Some(content) => content,
                        None if lines.peek().is_none() && !line.ends_with('\n') => line,
                        None => return None,
                    };
                    if content.contains('\r') {
                        return None;
                    }
                }
                raw.replace("\r\n", "\n")
            } else {
                raw.to_owned()
            };
            (!reserved_frontmatter(&text)).then_some((Self { bom, crlf }, text))
        }

        fn encode(self, text: &str) -> Result<Vec<u8>, Refusal> {
            if text.len() > FILE_LIMIT {
                return Err(Refusal::TooLarge);
            }
            if text.contains(['\0', '\r']) || reserved_frontmatter(text) {
                return Err(Refusal::Ineligible);
            }
            let mut raw = String::with_capacity(text.len() + usize::from(self.bom) * 3);
            if self.bom {
                raw.push('\u{feff}');
            }
            if self.crlf {
                for line in text.split_inclusive('\n') {
                    if let Some(line) = line.strip_suffix('\n') {
                        raw.push_str(line);
                        raw.push_str("\r\n");
                    } else {
                        raw.push_str(line);
                    }
                }
            } else {
                raw.push_str(text);
            }
            if raw.len() > FILE_LIMIT {
                return Err(Refusal::TooLarge);
            }
            Ok(raw.into_bytes())
        }
    }

    fn reserved_frontmatter(text: &str) -> bool {
        // Generated Brauser formats use a top-level Brauser block. Refuse
        // that marker even in a copied or incompletely delimited header.
        let Some(header) = text.trim_start_matches('\u{feff}').strip_prefix("---\n") else {
            return false;
        };
        header
            .lines()
            .take_while(|line| *line != "---" && *line != "...")
            .any(|line| {
                line.split_once(':').is_some_and(|(key, _)| {
                    matches!(key.trim_end(), "brauser" | "\"brauser\"" | "'brauser'")
                })
            })
    }

    fn frame_fits(response: &Response) -> bool {
        serde_json::to_vec(response).is_ok_and(|bytes| bytes.len() <= MAX_OUTBOUND_BYTES)
    }

    fn opened_response(id: &str, token: &str, base: &Stamp, text: String) -> Response {
        Response::WorkspaceEditOpened(WorkspaceEditOpened {
            protocol_version: PROTOCOL_VERSION,
            request_id: id.to_owned(),
            edit_token: token.to_owned(),
            revision: hex::encode(base.digest),
            text,
        })
    }

    #[derive(Debug)]
    enum Refusal {
        Stale,
        Ineligible,
        TooLarge,
        Canceled,
        Io,
    }

    impl Refusal {
        fn response(self, id: &str) -> Response {
            match self {
                Self::Stale => error(
                    id,
                    ErrorCode::Conflict,
                    "The document or its permissions changed. Open it again before saving.",
                ),
                Self::Ineligible => edit_unavailable(id),
                Self::TooLarge => error(
                    id,
                    ErrorCode::MessageTooLarge,
                    "The complete Markdown does not fit in the editor.",
                ),
                Self::Canceled => {
                    error(id, ErrorCode::Cancelled, "Markdown selection was canceled.")
                }
                Self::Io => error(
                    id,
                    ErrorCode::Internal,
                    "Could not finish the Markdown save.",
                ),
            }
        }
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    struct Permissions {
        uid: u32,
        gid: u32,
        mode: u16,
        flags: u32,
    }

    impl Permissions {
        fn file(file: &File) -> Result<Self> {
            let stat = fstat(file)?;
            ensure!(stat.st_nlink == 1, "file has aliases");
            require_plain_acl(file)?;
            Ok(Self {
                uid: stat.st_uid,
                gid: stat.st_gid,
                mode: stat.st_mode,
                flags: stat.st_flags,
            })
        }

        fn editable(self) -> bool {
            self.uid == rustix::process::geteuid().as_raw()
                && self.mode & 0o200 != 0
                && self.mode & 0o7000 == 0
                && self.flags == 0
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    struct Stamp {
        instance: [u8; 32],
        digest: [u8; 32],
        permissions: Permissions,
        attributes: Attributes,
    }

    struct Checked {
        bytes: Vec<u8>,
        file: File,
        metadata: cap_std::fs::Metadata,
        stamp: Stamp,
    }

    impl Checked {
        fn read(parent: &Dir, name: &str) -> Result<Self> {
            let Inspection::Present(occupant) = Occupant::inspect(parent, name.into())? else {
                anyhow::bail!("file is unavailable");
            };
            ensure!(
                occupant.reservation() <= FILE_LIMIT as u64 + 1,
                "file exceeds edit limit"
            );
            let (bytes, file, metadata) = occupant.read_opened()?;
            let stamp = Stamp {
                instance: instance(&file).context("file identity is unavailable")?,
                digest: digest(&bytes),
                permissions: Permissions::file(&file)?,
                attributes: checked_attributes(&file)?,
            };
            ensure!(
                same_occupant(&metadata, &file.metadata()?)?,
                "file changed during inspection"
            );
            Ok(Self {
                bytes,
                file,
                metadata,
                stamp,
            })
        }

        fn can_write(&self, parent: &Dir, name: &str) -> Result<()> {
            ensure!(
                self.stamp.permissions.editable(),
                "document permissions do not allow editing"
            );
            let opened = parent.open_with(name, &writable_options())?;
            ensure!(
                same_occupant(&self.metadata, &opened.metadata()?)?
                    && instance(&opened) == Some(self.stamp.instance)
                    && Permissions::file(&opened)? == self.stamp.permissions,
                "document changed before opening it for writing"
            );
            Ok(())
        }

        fn read_evidence(&self) -> super::super::ReadEvidence {
            super::super::ReadEvidence {
                metadata: self.metadata.clone(),
                instance: Some(self.stamp.instance),
            }
        }
    }

    fn require_plain_acl(file: impl AsFd) -> Result<()> {
        ensure!(
            calcifer_macos_acl::read_acl(file.as_fd())?.is_empty(),
            "extended ACLs are unsupported"
        );
        Ok(())
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    struct Attributes {
        complete: [u8; 32],
        preserved: [u8; 32],
        quarantine: Option<[u8; 32]>,
    }

    impl Attributes {
        fn preserves(&self, source: &Self) -> bool {
            // Keep any quarantine macOS adds. An existing quarantine tag
            // must survive byte-for-byte, just like other attributes.
            self.preserved == source.preserved
                && source
                    .quarantine
                    .is_none_or(|tag| self.quarantine == Some(tag))
        }
    }

    #[derive(Default)]
    struct AttributeDigests {
        complete: Sha256,
        preserved: Sha256,
        quarantine: Option<[u8; 32]>,
    }

    impl AttributeDigests {
        fn record(&mut self, name: &[u8], value: &[u8]) {
            fn hash(hasher: &mut Sha256, name: &[u8], value: &[u8]) {
                hasher.update(name);
                hasher.update([0]);
                hasher.update((value.len() as u64).to_be_bytes());
                hasher.update(value);
            }

            hash(&mut self.complete, name, value);
            // Darwin may assign different provenance to a cloned inode.
            // Compare that attribute on the same inode, not across a clone.
            match name {
                b"com.apple.provenance" => {}
                b"com.apple.quarantine" => self.quarantine = Some(digest(value)),
                _ => hash(&mut self.preserved, name, value),
            }
        }

        fn finish(self) -> Attributes {
            Attributes {
                complete: self.complete.finalize().into(),
                preserved: self.preserved.finalize().into(),
                quarantine: self.quarantine,
            }
        }
    }

    fn checked_attributes(file: &File) -> Result<Attributes> {
        const ATTRIBUTE_LIMIT: usize = 256 * 1024;
        const MAX_NAMES: usize = 4096;
        let mut digests = AttributeDigests::default();
        let mut names = [0; MAX_NAMES];
        let count = flistxattr(file, &mut names[..])?;
        let mut names: Vec<_> = names[..count]
            .split(|byte| *byte == 0)
            .filter(|name| !name.is_empty())
            .collect();
        ensure!(names.len() <= 32, "too many extended attributes");
        names.sort_unstable();
        let mut remaining = ATTRIBUTE_LIMIT;
        for name in names {
            let name = OsStr::from_bytes(name);
            let size = fgetxattr_query(file, name)?;
            ensure!(
                size <= remaining,
                "extended attributes exceed the edit limit"
            );
            // A nonempty buffer also verifies a candidate zero-length value.
            let mut bytes = vec![0; size.max(1)];
            let read = fgetxattr(file, name, bytes.as_mut_slice())?;
            ensure!(read == size, "extended attribute changed while reading");
            remaining -= size;
            digests.record(name.as_bytes(), &bytes[..read]);
        }
        ensure!(
            flistxattr_query(file)? == count,
            "extended attributes changed while reading"
        );
        Ok(digests.finish())
    }

    fn instance(file: &File) -> Option<[u8; 32]> {
        shortlist::instance(&file.try_clone().ok()?.into_std())
    }

    fn directory_instance(dir: &Dir) -> Option<[u8; 32]> {
        shortlist::instance(&dir.try_clone().ok()?.into_std_file())
    }

    fn writable_options() -> OpenOptions {
        let mut options = OpenOptions::new();
        options
            .read(true)
            .write(true)
            .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32);
        options
    }

    fn supported_volume(root: &Dir) -> bool {
        fstatfs(root).is_ok_and(|fs| {
            let fs_type = fs.f_fstypename.iter().take_while(|&&byte| byte != 0);
            fs.f_flags & (MNT_LOCAL | MNT_RDONLY) == MNT_LOCAL
                && fs_type.map(|&byte| byte as u8).eq(*b"apfs")
        })
    }

    fn eligible_path(config: &ConfigStore, root: &Dir, path: &Path) -> bool {
        if !is_markdown(path)
            || path.components().count() > MAX_DEPTH
            || !path.components().all(|part| {
                matches!(part, Component::Normal(part) if part.to_str()
                    .is_some_and(|part| !part.starts_with('.') && !part.chars().any(char::is_control)))
            })
        {
            return false;
        }
        let Some(chosen) = config.knowledge_base_dir() else {
            return false;
        };
        let Some(storage) = config.snapshot().storage.as_ref() else {
            return false;
        };
        let (managed, mut exclusions) = knowledge_exclusions(config);
        let (Ok(support), Ok(cache)) = (config.dir(), config.cache_dir()) else {
            return false;
        };
        for reserved in [
            Path::new(&storage.root).join(crate::layout::NOTES_DIR),
            Path::new(&storage.root).join(&storage.pages_dir),
            support.to_path_buf(),
            cache,
        ] {
            if strip_prefix(&chosen, &reserved).is_some() {
                return false;
            }
            if let Some(relative) = strip_prefix(&reserved, &chosen) {
                exclusions.push(relative);
            }
        }
        !managed && !knowledge_path_excluded(root, path, &exclusions)
    }

    struct Target {
        root: Dir,
        parent: Dir,
        name: String,
        checked: Checked,
    }

    impl Target {
        fn open(root: &Dir, path: &Path) -> Result<Self> {
            Self::in_parent(root.try_clone()?, Self::parent(root, path)?, path)
        }

        fn parent(root: &Dir, path: &Path) -> Result<Dir> {
            let relative_parent = path.parent().context("missing document parent")?;
            let parent = relative_dir(root, relative_parent)?;
            ensure!(
                fstat(&parent)?.st_dev == fstat(root)?.st_dev,
                "document crosses a mount"
            );
            require_plain_acl(&parent)?;
            Ok(parent)
        }

        fn in_parent(root: Dir, parent: Dir, path: &Path) -> Result<Self> {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .context("invalid filename")?
                .to_owned();
            let checked = Checked::read(&parent, &name)?;
            Ok(Self {
                root,
                parent,
                name,
                checked,
            })
        }
    }

    #[derive(Clone)]
    struct Basis {
        path: PathBuf,
        config_revision: String,
        source_revision: String,
        root_id: String,
        parent_instance: [u8; 32],
        stamp: Stamp,
    }

    impl Basis {
        fn open(&self, config: &ConfigStore) -> Result<Target, Refusal> {
            let (root, parent) = self.directories(config)?;
            Target::in_parent(root, parent, &self.path).map_err(|_| Refusal::Stale)
        }

        fn open_expected(&self, config: &ConfigStore) -> Result<Target, Refusal> {
            let target = self.open(config)?;
            if target.checked.stamp != self.stamp {
                return Err(Refusal::Stale);
            }
            target
                .checked
                .can_write(&target.parent, &target.name)
                .map_err(|_| Refusal::Ineligible)?;
            Ok(target)
        }

        fn directories(&self, config: &ConfigStore) -> Result<(Dir, Dir), Refusal> {
            if config.revision() != self.config_revision
                || Settings::local_revision(config).as_ref() != Some(&self.source_revision)
                || !config.knowledge_base_dir().is_some_and(|chosen| {
                    chosen
                        .symlink_metadata()
                        .is_ok_and(|metadata| metadata.is_dir())
                })
            {
                return Err(Refusal::Ineligible);
            }
            let (root, root_id) = Roots::open_knowledge(config).ok_or(Refusal::Ineligible)?;
            if root_id != self.root_id
                || !supported_volume(&root)
                || !eligible_path(config, &root, &self.path)
            {
                return Err(Refusal::Ineligible);
            }
            let parent = Target::parent(&root, &self.path).map_err(|_| Refusal::Ineligible)?;
            if directory_instance(&parent) != Some(self.parent_instance) {
                return Err(Refusal::Ineligible);
            }
            Ok((root, parent))
        }

        fn fence(&self, config: &ConfigStore, lock: &ConfigLock) -> bool {
            lock.still_names_held_file()
                && config
                    .disk_revision_matches_locked(lock, &self.config_revision)
                    .unwrap_or(false)
                && Settings::local_revision(config).as_ref() == Some(&self.source_revision)
        }
    }

    pub(super) struct Preview {
        scan_id: String,
        index: u32,
        basis: Basis,
    }

    impl Preview {
        pub(super) fn capture(
            config: &ConfigStore,
            scan: &Scan,
            index: u32,
            root: &Dir,
            found: &Location,
            read: &CheckedRead,
        ) -> Option<Self> {
            if found.kind != Kind::Knowledge
                || found.instance.is_none()
                || found.instance != read.evidence.instance
                || read.bytes.len() > FILE_LIMIT
                || !supported_volume(root)
                || !eligible_path(config, root, &found.path)
            {
                return None;
            }
            let source_revision = Settings::local_revision(config)?;
            let path = found.path.clone();
            let target = Target::open(root, &path).ok()?;
            if Some(target.checked.stamp.instance) != found.instance
                || target.checked.stamp.digest != found.digest
            {
                return None;
            }
            let basis = Basis {
                path,
                config_revision: config.revision().into(),
                source_revision,
                root_id: scan.source_identity(Kind::Knowledge)?.clone(),
                parent_instance: directory_instance(&target.parent)?,
                stamp: target.checked.stamp.clone(),
            };
            let (_, text) = Format::parse(&target.checked.bytes)?;
            target
                .checked
                .can_write(&target.parent, &target.name)
                .ok()?;
            // Bound the possible complete open response, including a worst-case
            // escaped request ID. Actual replies are also checked before use.
            let max_id = "\\".repeat(128);
            frame_fits(&opened_response(
                &max_id,
                &Uuid::nil().to_string(),
                &basis.stamp,
                text,
            ))
            .then(|| Self {
                scan_id: scan.id.clone(),
                index,
                basis,
            })
        }
    }

    pub(super) struct Session {
        token: String,
        expires: Instant,
        profile_key: String,
        basis: Basis,
        format: Format,
        reviewed: Option<(Stamp, Format)>,
        terminal: Option<Terminal>,
    }

    struct Terminal {
        reply: WorkspaceEditSaved,
        installed: Option<Stamp>,
    }

    impl Session {
        pub(super) fn matches(&self, token: &str) -> bool {
            self.token == token
        }

        fn intended_base(&self, revision: &str) -> Result<(Basis, Format), Refusal> {
            let mut basis = self.basis.clone();
            if hex::encode(basis.stamp.digest) == revision {
                return Ok((basis, self.format));
            }
            let (stamp, format) = self
                .reviewed
                .as_ref()
                .filter(|(stamp, _)| hex::encode(stamp.digest) == revision)
                .ok_or(Refusal::Stale)?;
            basis.stamp = stamp.clone();
            Ok((basis, *format))
        }
    }

    pub(super) fn begin(
        workspace: &mut Workspace,
        config: &mut ConfigStore,
        value: BeginWorkspaceEditRequest,
    ) -> Response {
        let id = value.request_id.clone();
        begin_with(workspace, config, value, crate::dialog::pick_markdown)
            .unwrap_or_else(|refusal| refusal.response(&id))
    }

    fn begin_with(
        workspace: &mut Workspace,
        config: &mut ConfigStore,
        value: BeginWorkspaceEditRequest,
        pick: impl FnOnce(&Path) -> Result<Option<PathBuf>>,
    ) -> Result<Response, Refusal> {
        let id = value.request_id;
        shortlist::profile_digest(&value.profile_key).ok_or(Refusal::Ineligible)?;
        let preview = workspace
            .edit
            .preview
            .as_ref()
            .filter(|preview| {
                preview.scan_id == value.scan_id
                    && preview.index == value.id
                    && workspace
                        .scan
                        .as_ref()
                        .is_some_and(|scan| scan.id == value.scan_id)
            })
            .ok_or(Refusal::Stale)?;
        let basis = preview.basis.clone();
        if !refresh_config(config) {
            return Err(Refusal::Ineligible);
        }
        basis.open_expected(config)?;
        let root_path = config.knowledge_base_dir().ok_or(Refusal::Ineligible)?;
        let candidate = root_path.join(&basis.path);
        let picked = pick(candidate.parent().ok_or(Refusal::Ineligible)?)
            .map_err(|_| Refusal::Ineligible)?
            .ok_or(Refusal::Canceled)?;
        if picked != candidate || !refresh_config(config) {
            return Err(Refusal::Ineligible);
        }
        let target = basis.open_expected(config)?;
        let (format, text) = Format::parse(&target.checked.bytes).ok_or(Refusal::Ineligible)?;
        let session = Session {
            token: Uuid::new_v4().to_string(),
            expires: Instant::now() + SESSION_LIFETIME,
            profile_key: value.profile_key,
            basis,
            format,
            reviewed: None,
            terminal: None,
        };
        let response = opened_response(&id, &session.token, &session.basis.stamp, text);
        if !frame_fits(&response) {
            return Err(Refusal::TooLarge);
        }
        let lock = config.lock_for_read().map_err(|_| Refusal::Ineligible)?;
        if !session.basis.fence(config, &lock) {
            return Err(Refusal::Ineligible);
        }
        session.basis.open_expected(config)?;
        workspace.edit.session = Some(session);
        Ok(response)
    }

    pub(super) fn save(
        workspace: &mut Workspace,
        config: &mut ConfigStore,
        value: SaveWorkspaceEditRequest,
    ) -> Response {
        let id = value.request_id.clone();
        save_with(workspace, config, value, |_| Ok(()), sync_exchange)
            .unwrap_or_else(|refusal| refusal.response(&id))
    }

    fn location(basis: &Basis, stamp: &Stamp) -> Location {
        Location {
            path: basis.path.clone(),
            kind: Kind::Knowledge,
            digest: stamp.digest,
            instance: Some(stamp.instance),
        }
    }

    fn pin_revision(
        config: &ConfigStore,
        basis: &Basis,
        checked: &Checked,
    ) -> Option<shortlist::PinRevision> {
        let found = location(basis, &checked.stamp);
        let read = CheckedRead {
            bytes: checked.bytes.clone(),
            reserved: checked.bytes.len() as u64 + 1,
            evidence: checked.read_evidence(),
        };
        shortlist::pin_revision_for_edit(config, &found, &read)
    }

    fn save_with(
        workspace: &mut Workspace,
        config: &mut ConfigStore,
        value: SaveWorkspaceEditRequest,
        before_exchange: impl FnOnce(&Target) -> io::Result<()>,
        sync_after: impl FnOnce(&Dir, &Dir) -> io::Result<()>,
    ) -> Result<Response, Refusal> {
        let id = value.request_id;
        let session = workspace
            .edit
            .session
            .as_mut()
            .filter(|session| {
                session.matches(&value.edit_token)
                    && session.expires > Instant::now()
                    && session.terminal.is_none()
            })
            .ok_or(Refusal::Stale)?;
        let (basis, format) = session.intended_base(&value.expected_revision)?;
        let basis = &basis;
        let bytes = format.encode(&value.text)?;
        if !frame_fits(&opened_response(
            &id,
            &session.token,
            &basis.stamp,
            value.text,
        )) {
            return Err(Refusal::TooLarge);
        }
        if !refresh_config(config) {
            return Err(Refusal::Ineligible);
        }
        let target = basis.open_expected(config)?;
        let unchanged = bytes == target.checked.bytes;
        let stage = if unchanged {
            None
        } else {
            Some(Stage::create(&target, &basis.path, &bytes).map_err(|_| Refusal::Io)?)
        };
        let prior = (!unchanged)
            .then(|| pin_revision(config, basis, &target.checked))
            .flatten();
        let lock = config.lock_for_read().map_err(|_| Refusal::Ineligible)?;
        if session.expires <= Instant::now() || !basis.fence(config, &lock) {
            return Err(Refusal::Ineligible);
        }
        let (outcome, installed, recovery_path) = if let Some(stage) = stage {
            match stage.publish(basis, config, &lock, before_exchange, sync_after)? {
                Published::Verified(checked) => (WorkspaceEditOutcome::Saved, Some(*checked), None),
                Published::Recovery(path) => {
                    (WorkspaceEditOutcome::RecoveryRequired, None, Some(path))
                }
            }
        } else {
            (
                WorkspaceEditOutcome::Unchanged,
                Some(basis.open_expected(config)?.checked),
                None,
            )
        };
        let installed_stamp = installed.as_ref().map(|checked| checked.stamp.clone());
        let mut reply = reply_for(&id, basis, outcome, installed.as_ref(), recovery_path);
        drop(lock);
        if outcome == WorkspaceEditOutcome::Saved
            && let (Some(prior), Some(checked)) = (prior, installed.as_ref())
        {
            reply.pins_updated = Some(pin_revision(config, basis, checked).is_some_and(|next| {
                shortlist::advance_pins_after_edit(config, &session.profile_key, &prior, &next)
            }));
        }
        session.terminal = Some(Terminal {
            reply: reply.clone(),
            installed: installed_stamp,
        });
        if !config
            .lock_for_read()
            .is_ok_and(|lock| basis.fence(config, &lock) && basis.directories(config).is_ok())
        {
            reply.title = None;
            reply.body = None;
            reply.truncated = None;
            reply.document_key = None;
            reply.recovery_path = None;
        }
        Ok(Response::WorkspaceEditSaved(reply))
    }

    fn reply_for(
        id: &str,
        basis: &Basis,
        outcome: WorkspaceEditOutcome,
        installed: Option<&Checked>,
        recovery_path: Option<String>,
    ) -> WorkspaceEditSaved {
        let checked_doc =
            installed.and_then(|checked| document(Kind::Knowledge, &basis.path, &checked.bytes));
        let (body, truncated) = checked_doc
            .as_ref()
            .map(|doc| preview_body(doc.body))
            .unzip();
        WorkspaceEditSaved {
            protocol_version: PROTOCOL_VERSION,
            request_id: id.to_owned(),
            outcome,
            revision: hex::encode(
                installed
                    .map_or(&basis.stamp, |checked| &checked.stamp)
                    .digest,
            ),
            title: checked_doc.map(|doc| doc.title),
            body: body.map(str::to_owned),
            truncated,
            document_key: installed
                .and_then(|checked| location(basis, &checked.stamp).document_key()),
            pins_updated: None,
            recovery_path,
        }
    }

    pub(super) fn check(
        workspace: &mut Workspace,
        config: &mut ConfigStore,
        value: CheckWorkspaceEditRequest,
    ) -> Response {
        let mut response = edit_status(value.request_id, WorkspaceEditState::Unavailable);
        let Some(session) = workspace.edit.session.as_mut().filter(|session| {
            session.matches(&value.edit_token) && session.expires > Instant::now()
        }) else {
            return Response::WorkspaceEditStatus(response);
        };
        if !refresh_config(config) {
            return Response::WorkspaceEditStatus(response);
        }
        let basis = &session.basis;
        let Ok(lock) = config.lock_for_read() else {
            return Response::WorkspaceEditStatus(response);
        };
        if !basis.fence(config, &lock) {
            return Response::WorkspaceEditStatus(response);
        }
        let Ok((root, parent)) = basis.directories(config) else {
            return Response::WorkspaceEditStatus(response);
        };
        let current = Target::in_parent(root, parent, &basis.path).ok();
        let mut reviewed = None;
        if let Some(terminal) = &session.terminal {
            let state = match (&terminal.installed, terminal.reply.outcome) {
                (_, WorkspaceEditOutcome::RecoveryRequired) => WorkspaceEditState::RecoveryRequired,
                (Some(installed), _)
                    if current
                        .as_ref()
                        .is_some_and(|current| *installed == current.checked.stamp) =>
                {
                    WorkspaceEditState::Saved
                }
                _ => WorkspaceEditState::Changed,
            };
            response.state = state;
            if matches!(
                state,
                WorkspaceEditState::Saved | WorkspaceEditState::RecoveryRequired
            ) {
                let mut result = terminal.reply.clone();
                result.request_id = response.request_id.clone();
                response.revision = Some(result.revision.clone());
                response.result = Some(result);
            }
        } else {
            response.state = WorkspaceEditState::Changed;
            if let Some(current) = current {
                if current.checked.stamp == basis.stamp {
                    response.state = WorkspaceEditState::Current;
                    response.revision = Some(hex::encode(basis.stamp.digest));
                } else if current.checked.stamp.instance == basis.stamp.instance
                    && current.checked.stamp.permissions == basis.stamp.permissions
                    && current.checked.stamp.attributes == basis.stamp.attributes
                    && let Some((format, text)) = Format::parse(&current.checked.bytes)
                {
                    response.revision = Some(hex::encode(current.checked.stamp.digest));
                    response.text = Some(text);
                    reviewed = Some((current.checked.stamp, format));
                }
            }
        }
        if !frame_fits(&Response::WorkspaceEditStatus(response.clone())) {
            response.text = None;
        } else if let Some(reviewed) = reviewed {
            // Check discloses a candidate base for explicit reconciliation.
            // An old Save continues to name the old bytes and still conflicts.
            session.reviewed = Some(reviewed);
        }
        Response::WorkspaceEditStatus(response)
    }

    struct Stage {
        parent: Dir,
        dir: Dir,
        directory_name: String,
        recovery_path: String,
        staged: Option<Stamp>,
        cleanup: bool,
    }

    enum Published {
        Verified(Box<Checked>),
        Recovery(String),
    }

    fn is_normal_relative_path(path: &Path) -> bool {
        // Split the exact bytes passed to Darwin.
        path.as_os_str()
            .as_bytes()
            .split(|&byte| byte == b'/')
            .all(|part| !matches!(part, b"" | b"." | b"..") && !part.contains(&0))
    }

    impl Stage {
        fn create(target: &Target, path: &Path, bytes: &[u8]) -> Result<Self> {
            let directory_name = format!(".brauser-edit-{}", Uuid::new_v4());
            let location = path
                .parent()
                .context("missing recovery parent")?
                .join(&directory_name)
                .join(RECOVERY_FILE);
            let recovery_path = location
                .to_str()
                .filter(|path| path.len() <= RECOVERY_LIMIT)
                .context("recovery location exceeds limit")?
                .to_owned();
            let parent = target.parent.try_clone()?;
            require_plain_acl(&parent)?;
            let mut builder = DirBuilder::new();
            builder.mode(0o700);
            parent.create_dir_with(&directory_name, &builder)?;
            let dir = match open_child(&parent, &directory_name) {
                Ok(dir) => dir,
                Err(error) => {
                    let _ = parent.remove_dir(&directory_name);
                    return Err(error.into());
                }
            };
            let mut stage = Self {
                parent,
                dir,
                directory_name,
                recovery_path,
                staged: None,
                cleanup: true,
            };
            let stat = fstat(&stage.dir)?;
            ensure!(
                stat.st_uid == rustix::process::geteuid().as_raw() && stat.st_mode & 0o777 == 0o700,
                "recovery directory is not private"
            );
            require_plain_acl(&stage.dir)?;
            ensure!(stage.still_named(), "recovery directory changed");
            fclonefileat(
                &target.checked.file,
                &stage.dir,
                RECOVERY_FILE,
                CloneFlags::empty(),
            )?;
            let mut file = stage.dir.open_with(RECOVERY_FILE, &writable_options())?;
            let instance = instance(&file).context("missing staged file identity")?;
            let permissions = Permissions::file(&file)?;
            ensure!(
                permissions == target.checked.stamp.permissions,
                "could not preserve file permissions"
            );
            let original_attributes = &target.checked.stamp.attributes;
            let clone_attributes = checked_attributes(&file)?;
            ensure!(
                clone_attributes.preserves(original_attributes),
                "could not preserve file attributes"
            );
            file.set_len(0)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            // Keep the staged inode's full post-write metadata, including
            // provenance and quarantine, for the exact publication check.
            let attributes = checked_attributes(&file)?;
            ensure!(
                attributes.preserves(&clone_attributes),
                "could not preserve file attributes"
            );
            stage.staged = Some(Stamp {
                instance,
                digest: digest(bytes),
                permissions,
                attributes,
            });
            sync_directory(&stage.dir)?;
            sync_directory(&stage.parent)?;
            Ok(stage)
        }

        fn still_named(&self) -> bool {
            open_child(&self.parent, &self.directory_name).is_ok_and(|current| {
                super::super::same_directory(&current, &self.dir).unwrap_or(false)
            })
        }

        fn publish(
            mut self,
            basis: &Basis,
            config: &ConfigStore,
            lock: &ConfigLock,
            before_exchange: impl FnOnce(&Target) -> io::Result<()>,
            sync_after: impl FnOnce(&Dir, &Dir) -> io::Result<()>,
        ) -> Result<Published, Refusal> {
            let staged = self.staged.as_ref().ok_or(Refusal::Io)?;
            let recovery_path = Path::new(&self.recovery_path);
            // macOS 15 rejects RENAME_RESOLVE_BENEATH. Both lookups start
            // at the checked root with only normal path components, and
            // RENAME_NOFOLLOW_ANY prevents traversing symlinks on either path.
            if !is_normal_relative_path(recovery_path) || !is_normal_relative_path(&basis.path) {
                return Err(Refusal::Ineligible);
            }
            if !self.still_named()
                || require_plain_acl(&self.dir).is_err()
                || !Checked::read(&self.dir, RECOVERY_FILE)
                    .is_ok_and(|checked| checked.stamp == *staged)
                || !basis.fence(config, lock)
            {
                return Err(Refusal::Stale);
            }
            let current = basis.open_expected(config)?;
            // The syscall requires an existing target. Once attempted, the
            // staging name can hold the user's original, so ordinary cleanup
            // may only resume after proving it still holds our staged file.
            before_exchange(&current).map_err(|_| Refusal::Io)?;
            self.cleanup = false;
            if let Err(exchange_error) = renameat_with(
                &current.root,
                recovery_path,
                &current.root,
                &basis.path,
                RenameFlags::EXCHANGE | RENAME_NOFOLLOW_ANY,
            ) {
                if self.still_named()
                    && Checked::read(&self.dir, RECOVERY_FILE)
                        .is_ok_and(|checked| checked.stamp == *staged)
                {
                    self.cleanup = true;
                    return Err(match exchange_error {
                        rustix::io::Errno::NOENT | rustix::io::Errno::LOOP => Refusal::Stale,
                        rustix::io::Errno::NOSYS
                        | rustix::io::Errno::OPNOTSUPP
                        | rustix::io::Errno::INVAL => Refusal::Ineligible,
                        _ => Refusal::Io,
                    });
                }
                return Ok(Published::Recovery(self.recovery_path.clone()));
            }
            let synced = sync_after(&self.dir, &current.parent).is_ok();
            if synced
                && self.still_named()
                && require_plain_acl(&self.dir).is_ok()
                && basis.fence(config, lock)
                && let Ok(installed) = basis.open(config)
                && installed.checked.stamp == *staged
                && self.remove_verified_previous(&basis.stamp)
            {
                return Ok(Published::Verified(Box::new(installed.checked)));
            }
            Ok(Published::Recovery(self.recovery_path.clone()))
        }

        fn remove_verified_previous(&self, expected: &Stamp) -> bool {
            if !Checked::read(&self.dir, RECOVERY_FILE).is_ok_and(|file| file.stamp == *expected)
                || self.dir.remove_file(RECOVERY_FILE).is_err()
            {
                return false;
            }
            if self.still_named() {
                let _ = self.parent.remove_dir(&self.directory_name);
            }
            true
        }
    }

    fn sync_exchange(stage: &Dir, parent: &Dir) -> io::Result<()> {
        sync_directory(stage).and(sync_directory(parent))
    }

    impl Drop for Stage {
        fn drop(&mut self) {
            if self.cleanup && self.still_named() {
                let _ = self.dir.remove_file(RECOVERY_FILE);
                let _ = self.parent.remove_dir(&self.directory_name);
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use std::fs;
        use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};

        use brauser_protocol::{ReadWorkspaceDocumentRequest, SearchDocumentWorkspaceRequest};

        use super::*;
        use crate::fsutil::rename_or_copy;

        struct Fixture {
            _temp: tempfile::TempDir,
            root: PathBuf,
            file: PathBuf,
            config: ConfigStore,
        }

        impl Fixture {
            fn new(bytes: &[u8]) -> Self {
                Self::new_in("study.md", bytes)
            }

            fn new_in(relative: &str, bytes: &[u8]) -> Self {
                let temp = tempfile::tempdir().unwrap();
                let path = temp.path().canonicalize().unwrap();
                let root = path.join("library");
                let home = path.join("home");
                fs::create_dir(&root).unwrap();
                fs::create_dir(&home).unwrap();
                let config = super::super::super::tests::selected_at(
                    path.join("support/config.toml"),
                    &home,
                    Some(&root),
                );
                let file = root.join(relative);
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                fs::write(&file, bytes).unwrap();
                Self {
                    _temp: temp,
                    root,
                    file,
                    config,
                }
            }

            fn preview(
                &mut self,
                workspace: &mut Workspace,
            ) -> (BeginWorkspaceEditRequest, Option<bool>) {
                let Response::DocumentWorkspaceBatch(batch) = workspace.search(
                    &mut self.config,
                    SearchDocumentWorkspaceRequest {
                        protocol_version: PROTOCOL_VERSION,
                        request_id: "search".into(),
                        query: "study".into(),
                        scan_id: None,
                        summaries_only: None,
                        browse: Some(false),
                        include_captures: None,
                    },
                ) else {
                    panic!("expected search batch")
                };
                let relative = self.file.strip_prefix(&self.root).unwrap();
                let id = batch
                    .items
                    .iter()
                    .find(|hit| Path::new(&hit.path) == relative)
                    .unwrap()
                    .id;
                let Response::WorkspaceDocument(preview) = workspace.read(
                    &mut self.config,
                    ReadWorkspaceDocumentRequest {
                        protocol_version: PROTOCOL_VERSION,
                        request_id: "preview".into(),
                        scan_id: batch.scan_id.clone(),
                        id,
                        shortlist_profile_key: None,
                        view_id: None,
                    },
                ) else {
                    panic!("expected preview")
                };
                let request = BeginWorkspaceEditRequest {
                    protocol_version: PROTOCOL_VERSION,
                    request_id: "edit".into(),
                    scan_id: batch.scan_id,
                    id,
                    profile_key: "a".repeat(64),
                };
                (request, preview.editable)
            }

            fn open(&mut self, workspace: &mut Workspace) -> WorkspaceEditOpened {
                let (request, editable) = self.preview(workspace);
                assert_eq!(editable, Some(true));
                let pick_file = self.file.clone();
                let Response::WorkspaceEditOpened(opened) =
                    begin_with(workspace, &mut self.config, request, |directory| {
                        assert_eq!(directory, pick_file.parent().unwrap());
                        Ok(Some(pick_file))
                    })
                    .unwrap()
                else {
                    panic!("expected full source")
                };
                opened
            }

            fn save(
                &mut self,
                workspace: &mut Workspace,
                opened: &WorkspaceEditOpened,
                text: &str,
            ) -> Response {
                workspace.save_edit(&mut self.config, save_request(opened, text))
            }

            fn check(
                &mut self,
                workspace: &mut Workspace,
                opened: &WorkspaceEditOpened,
            ) -> WorkspaceEditStatus {
                let response = workspace.check_edit(
                    &mut self.config,
                    CheckWorkspaceEditRequest {
                        protocol_version: PROTOCOL_VERSION,
                        request_id: "check".into(),
                        edit_token: opened.edit_token.clone(),
                    },
                );
                let Response::WorkspaceEditStatus(status) = response else {
                    panic!("expected status")
                };
                status
            }
        }

        fn save_request(opened: &WorkspaceEditOpened, text: &str) -> SaveWorkspaceEditRequest {
            SaveWorkspaceEditRequest {
                protocol_version: PROTOCOL_VERSION,
                request_id: "save".into(),
                edit_token: opened.edit_token.clone(),
                expected_revision: opened.revision.clone(),
                text: text.into(),
            }
        }

        #[test]
        fn clone_accepts_new_quarantine_and_preserves_all_existing_attributes_except_provenance() {
            let attributes = |provenance: &[u8], quarantine: Option<&[u8]>, similar: &[u8]| {
                let mut digests = AttributeDigests::default();
                digests.record(b"com.apple.provenance", provenance);
                digests.record(b"com.apple.provenance.extra", similar);
                if let Some(tag) = quarantine {
                    digests.record(b"com.apple.quarantine", tag);
                }
                digests.finish()
            };

            let source = attributes(b"source", None, b"ordinary");
            let relabelled = attributes(b"clone", None, b"ordinary");
            let quarantined = attributes(b"clone", Some(b"tag"), b"ordinary");
            assert!(relabelled.preserves(&source));
            assert!(quarantined.preserves(&source));
            assert_ne!(source.complete, relabelled.complete);
            assert_ne!(relabelled.complete, quarantined.complete);

            assert!(attributes(b"source", Some(b"tag"), b"ordinary").preserves(&quarantined));
            assert!(!relabelled.preserves(&quarantined));
            assert!(!attributes(b"clone", Some(b"replaced"), b"ordinary").preserves(&quarantined));
            assert!(!attributes(b"clone", Some(b"tag"), b"changed").preserves(&quarantined));
        }

        #[test]
        fn staging_refuses_changed_preserved_attributes_without_touching_either_file() {
            let fixture = Fixture::new(b"# Study\nOriginal\n");
            let peer = fixture.root.join("peer.md");
            fs::write(&peer, b"Another original\n").unwrap();
            let root = Dir::open_ambient_dir(&fixture.root, cap_std::ambient_authority()).unwrap();
            let target = Target::open(&root, Path::new("study.md")).unwrap();
            rustix::fs::setxattr(
                &fixture.file,
                "user.markdown-fixture",
                b"new external metadata",
                rustix::fs::XattrFlags::empty(),
            )
            .unwrap();
            let before = Checked::read(&root, "study.md").unwrap().stamp;
            let peer_before = Checked::read(&root, "peer.md").unwrap().stamp;

            let error = Stage::create(&target, Path::new("study.md"), b"draft")
                .err()
                .expect("staging must refuse the changed metadata");

            assert_eq!(error.to_string(), "could not preserve file attributes");
            assert_eq!(Checked::read(&root, "study.md").unwrap().stamp, before);
            assert_eq!(Checked::read(&root, "peer.md").unwrap().stamp, peer_before);
            assert_eq!(fixture.root.read_dir().unwrap().count(), 2);
        }

        #[test]
        fn source_above_preview_round_trips_bom_crlf_and_final_newline() {
            let original = format!(
                "\u{feff}---\r\ntitle: A study\r\n---\r\n\r\n# Notes\r\n{}\r\nlast  ",
                "a".repeat(150_000)
            );
            let mut fixture = Fixture::new_in("shelf/notes/study.md", original.as_bytes());
            fs::set_permissions(&fixture.file, fs::Permissions::from_mode(0o640)).unwrap();
            let attribute = "user.markdown-fixture";
            rustix::fs::setxattr(
                &fixture.file,
                attribute,
                b"fixture label",
                rustix::fs::XattrFlags::empty(),
            )
            .unwrap();
            let mut workspace = Workspace::default();
            let opened = fixture.open(&mut workspace);
            assert_eq!(opened.revision, hex::encode(digest(original.as_bytes())));
            assert_eq!(
                opened.text,
                original
                    .trim_start_matches('\u{feff}')
                    .replace("\r\n", "\n")
            );
            let edited = opened.text.replace("last  ", "revised \u{00e9}  ");
            let response = fixture.save(&mut workspace, &opened, &edited);
            let Response::WorkspaceEditSaved(saved) = response else {
                panic!("{response:?}")
            };
            assert_eq!(saved.outcome, WorkspaceEditOutcome::Saved);
            assert_eq!(saved.truncated, Some(true));
            assert_eq!(saved.pins_updated, Some(true));
            let expected = original.replace("last  ", "revised \u{00e9}  ");
            assert_eq!(fs::read(&fixture.file).unwrap(), expected.as_bytes());
            assert_eq!(fs::metadata(&fixture.file).unwrap().mode() & 0o777, 0o640);
            let mut value = [0; 32];
            let length = rustix::fs::getxattr(&fixture.file, attribute, &mut value[..]).unwrap();
            assert_eq!(&value[..length], b"fixture label");
            assert_eq!(saved.revision, hex::encode(digest(expected.as_bytes())));
            assert_eq!(fixture.root.read_dir().unwrap().count(), 1);
            let parent = fixture.file.parent().unwrap();
            assert_eq!(fs::read_dir(parent).unwrap().count(), 1);
        }

        #[test]
        fn noop_leaves_original_inode_and_cancel_revokes_the_token() {
            let mut fixture = Fixture::new(b"# Study\nSame bytes\n");
            let mut workspace = Workspace::default();
            let opened = fixture.open(&mut workspace);
            let before = fs::metadata(&fixture.file).unwrap();
            assert!(matches!(
                fixture.save(&mut workspace, &opened, &opened.text),
                Response::WorkspaceEditSaved(saved) if saved.outcome == WorkspaceEditOutcome::Unchanged
            ));
            let current = fs::metadata(&fixture.file).unwrap();
            assert_eq!(
                (before.ino(), before.modified().unwrap()),
                (current.ino(), current.modified().unwrap())
            );
            let opened = fixture.open(&mut workspace);
            assert!(matches!(
                workspace.cancel_edit(CancelWorkspaceEditRequest {
                    protocol_version: PROTOCOL_VERSION,
                    request_id: "cancel".into(),
                    edit_token: opened.edit_token.clone(),
                }),
                Response::WorkspaceEditCanceled(_)
            ));
            assert_eq!(
                fixture.check(&mut workspace, &opened).state,
                WorkspaceEditState::Unavailable
            );
        }

        #[test]
        fn identical_replacement_and_wrong_picker_target_are_refused() {
            let mut fixture = Fixture::new(b"# Study\nSame bytes\n");
            let mut workspace = Workspace::default();
            let (request, editable) = fixture.preview(&mut workspace);
            assert_eq!(editable, Some(true));
            let other = fixture.root.join("other.md");
            fs::write(&other, b"# Study\nSame bytes\n").unwrap();
            assert!(matches!(
                begin_with(&mut workspace, &mut fixture.config, request, |_| Ok(Some(
                    other.clone()
                ))),
                Err(Refusal::Ineligible)
            ));
            let opened = fixture.open(&mut workspace);
            crate::fsutil::rename_or_copy(&other, &fixture.file).unwrap();
            let status = fixture.check(&mut workspace, &opened);
            assert_eq!(status.state, WorkspaceEditState::Changed);
            assert!(status.text.is_none());
            assert!(
                matches!(fixture.save(&mut workspace, &opened, "pending"), Response::Error(error) if error.code == ErrorCode::Conflict)
            );
            assert_eq!(fs::read(&fixture.file).unwrap(), b"# Study\nSame bytes\n");
        }

        #[test]
        fn two_sessions_reconcile_only_the_verified_save_and_revoked_root_redacts() {
            let mut fixture = Fixture::new(b"# Study\nBefore\n");
            let (mut first, mut second) = (Workspace::default(), Workspace::default());
            let opened = fixture.open(&mut first);
            let other = fixture.open(&mut second);
            assert_eq!(
                fixture.check(&mut second, &opened).state,
                WorkspaceEditState::Unavailable
            );
            assert!(
                matches!(fixture.save(&mut first, &opened, "first draft"), Response::WorkspaceEditSaved(saved) if saved.outcome == WorkspaceEditOutcome::Saved)
            );
            let status = fixture.check(&mut first, &opened);
            assert_eq!(status.state, WorkspaceEditState::Saved);
            assert_eq!(status.result.unwrap().request_id, "check");
            assert!(
                matches!(fixture.save(&mut second, &other, "second draft"), Response::Error(error) if error.code == ErrorCode::Conflict)
            );
            assert_eq!(fs::read(&fixture.file).unwrap(), b"first draft");
            crate::fsutil::rename_or_copy(
                &fixture.root,
                &fixture.root.with_file_name("old-library"),
            )
            .unwrap();
            fs::create_dir(&fixture.root).unwrap();
            fs::write(&fixture.file, b"replacement root").unwrap();
            let status = fixture.check(&mut first, &opened);
            assert_eq!(status.state, WorkspaceEditState::Unavailable);
            assert!(status.result.is_none() && status.revision.is_none() && status.text.is_none());
            assert!(matches!(
                fixture.save(&mut second, &other, "another draft"),
                Response::Error(_)
            ));
            assert_eq!(fs::read(&fixture.file).unwrap(), b"replacement root");
        }

        #[test]
        fn same_file_changes_require_explicit_save_against_a_reviewed_revision() {
            let mut fixture = Fixture::new(b"# Study\nOriginal\n");
            let mut workspace = Workspace::default();
            let opened = fixture.open(&mut workspace);
            let changed = b"# Study\r\nExternal\r\n";
            fs::write(&fixture.file, changed).unwrap();
            let mut reconciled = save_request(&opened, "# Study\nBoth edits\n");
            reconciled.expected_revision = hex::encode(digest(changed));
            assert!(matches!(
                workspace.save_edit(&mut fixture.config, reconciled.clone()),
                Response::Error(error) if error.code == ErrorCode::Conflict
            ));
            let status = fixture.check(&mut workspace, &opened);
            assert_eq!(status.state, WorkspaceEditState::Changed);
            assert_eq!(status.text.as_deref(), Some("# Study\nExternal\n"));
            assert_eq!(status.revision, Some(reconciled.expected_revision.clone()));
            assert!(matches!(
                fixture.save(&mut workspace, &opened, "old draft"),
                Response::Error(error) if error.code == ErrorCode::Conflict
            ));
            assert!(matches!(
                workspace.save_edit(&mut fixture.config, reconciled),
                Response::WorkspaceEditSaved(saved) if saved.outcome == WorkspaceEditOutcome::Saved
            ));
            assert_eq!(
                fs::read(&fixture.file).unwrap(),
                b"# Study\r\nBoth edits\r\n"
            );
        }

        #[test]
        fn late_external_edit_is_preserved_and_sync_failure_reconciles_as_recovery() {
            for failed_sync in [false, true] {
                let mut fixture = Fixture::new(b"# Study\nOriginal\n");
                let mut workspace = Workspace::default();
                let opened = fixture.open(&mut workspace);
                let original = b"# Study\nOriginal\n";
                let changed = b"# Study\nOther editor\n";
                let response = save_with(
                    &mut workspace,
                    &mut fixture.config,
                    save_request(&opened, "our draft"),
                    |target| {
                        if !failed_sync {
                            target.parent.write(&target.name, changed)?;
                        }
                        Ok(())
                    },
                    |stage, parent| {
                        if failed_sync {
                            return Err(io::Error::other("fixture sync failure"));
                        }
                        sync_exchange(stage, parent)
                    },
                )
                .unwrap();
                let Response::WorkspaceEditSaved(saved) = response else {
                    panic!("{response:?}")
                };
                assert_eq!(saved.outcome, WorkspaceEditOutcome::RecoveryRequired);
                assert!(
                    saved.title.is_none() && saved.body.is_none() && saved.pins_updated.is_none()
                );
                let recovery = fixture.root.join(saved.recovery_path.unwrap());
                assert_eq!(
                    fs::read(recovery).unwrap().as_slice(),
                    if failed_sync {
                        &original[..]
                    } else {
                        &changed[..]
                    }
                );
                assert_eq!(fs::read(&fixture.file).unwrap(), b"our draft");
                let status = fixture.check(&mut workspace, &opened);
                assert_eq!(status.state, WorkspaceEditState::RecoveryRequired);
                assert_eq!(
                    status.result.unwrap().outcome,
                    WorkspaceEditOutcome::RecoveryRequired
                );
            }
        }

        #[test]
        fn exchange_never_follows_a_late_symlink_or_recreates_a_missing_name() {
            for use_link in [false, true] {
                let mut fixture = Fixture::new(b"# Study\nOriginal\n");
                let mut workspace = Workspace::default();
                let opened = fixture.open(&mut workspace);
                let control = fixture.root.join("control.txt");
                fs::write(&control, b"other file").unwrap();
                let result = save_with(
                    &mut workspace,
                    &mut fixture.config,
                    save_request(&opened, "our draft"),
                    |_| {
                        fs::remove_file(&fixture.file)?;
                        if use_link {
                            symlink(&control, &fixture.file)?;
                        }
                        Ok(())
                    },
                    sync_exchange,
                );
                assert_eq!(fs::read(&control).unwrap(), b"other file");
                if !use_link {
                    assert!(matches!(result, Err(Refusal::Stale)), "{result:?}");
                    assert!(!fixture.file.exists());
                } else if let Ok(Response::WorkspaceEditSaved(saved)) = result {
                    // Darwin may exchange the final link itself without
                    // traversing it. Preserve the displaced link and draft.
                    assert_eq!(saved.outcome, WorkspaceEditOutcome::RecoveryRequired);
                    assert_eq!(
                        fs::read_link(fixture.root.join(saved.recovery_path.unwrap())).unwrap(),
                        control
                    );
                    assert_eq!(fs::read(&fixture.file).unwrap(), b"our draft");
                } else {
                    assert!(matches!(result, Err(Refusal::Stale)), "{result:?}");
                    assert_eq!(fs::read_link(&fixture.file).unwrap(), control);
                }
            }
        }

        #[test]
        fn exchange_requires_normal_relative_paths() {
            for path in ["study.md", "section/.brauser-edit-fixture/previous.md"] {
                assert!(is_normal_relative_path(Path::new(path)), "{path:?}");
            }
            for path in [
                "",
                "/study.md",
                "./study.md",
                "section/./study.md",
                "section/../study.md",
                "section//study.md",
                "study.md/",
                "study\0.md",
            ] {
                assert!(!is_normal_relative_path(Path::new(path)), "{path:?}");
            }
        }

        #[test]
        fn exchange_refuses_a_late_intermediate_symlink() {
            let original = b"# Study\nOriginal\n";
            let unrelated = b"# Other\nOutside the chosen root\n";
            let mut fixture = Fixture::new_in("section/study.md", original);
            let mut workspace = Workspace::default();
            let opened = fixture.open(&mut workspace);
            let section = fixture.file.parent().unwrap();
            let moved = fixture.root.parent().unwrap().join("moved");
            let moved_original = moved.join("original.md");
            let referent = moved.join("study.md");
            let original_inode = fs::metadata(&fixture.file).unwrap().ino();
            let result = save_with(
                &mut workspace,
                &mut fixture.config,
                save_request(&opened, "our draft"),
                |_| {
                    rename_or_copy(section, &moved)?;
                    rename_or_copy(&referent, &moved_original)?;
                    fs::write(&referent, unrelated)?;
                    // Both exchange paths would resolve through this link,
                    // including the private staging entry inside the moved directory.
                    symlink(&moved, section)
                },
                sync_exchange,
            );
            assert!(matches!(result, Err(Refusal::Stale)), "{result:?}");
            assert_eq!(fs::read_link(section).unwrap(), moved);
            assert_eq!(fs::read(&referent).unwrap(), unrelated);
            assert_eq!(fs::read(&moved_original).unwrap(), original);
            assert_eq!(fs::metadata(&moved_original).unwrap().ino(), original_inode);
            assert_eq!(moved.read_dir().unwrap().count(), 2);
        }

        #[test]
        fn unsupported_representations_and_links_stay_in_the_reader() {
            for bytes in [
                b"# Study\r\nMixed\n".as_slice(),
                b"---\nbrauser:\n  kind: summary\n---\n# Study\n".as_slice(),
                b"# Study\nNUL\0".as_slice(),
            ] {
                let mut fixture = Fixture::new(bytes);
                assert_eq!(fixture.preview(&mut Workspace::default()).1, None);
            }
            let mut fixture = Fixture::new(b"# Study\nOrdinary\n");
            fs::hard_link(&fixture.file, fixture.root.join("alias.md")).unwrap();
            assert_eq!(fixture.preview(&mut Workspace::default()).1, None);
            let expensive_json = "\u{0001}".repeat(FILE_LIMIT / 2 + FILE_LIMIT / 8);
            let mut fixture = Fixture::new(format!("# Study\n{expensive_json}").as_bytes());
            assert_eq!(fixture.preview(&mut Workspace::default()).1, None);
        }

        #[test]
        fn inheritable_acl_revokes_edit_and_creates_no_recovery_directory() {
            let original = b"# Study\nBefore\n";
            let mut fixture = Fixture::new(original);
            let mut workspace = Workspace::default();
            let opened = fixture.open(&mut workspace);
            // Change only this synthetic parent, after the original file
            // and edit basis exist.
            let chmod = std::process::Command::new("/bin/chmod")
                .args([
                    "+a",
                    "everyone allow list,readattr,file_inherit,directory_inherit",
                ])
                .arg(&fixture.root)
                .output()
                .unwrap();
            assert!(chmod.status.success(), "{:?}", chmod.stderr);
            assert_eq!(
                fixture.check(&mut workspace, &opened).state,
                WorkspaceEditState::Unavailable
            );
            assert!(matches!(
                fixture.save(&mut workspace, &opened, "unsaved text"),
                Response::Error(error) if error.code == ErrorCode::ServiceUnavailable
            ));
            assert_eq!(fs::read(&fixture.file).unwrap(), original);
            assert_eq!(fixture.root.read_dir().unwrap().count(), 1);
            assert_eq!(fixture.preview(&mut Workspace::default()).1, None);
        }
    }
}
