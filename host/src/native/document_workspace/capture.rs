use std::path::Path;

use crate::index::artifact_file;
use crate::layout::ARTIFACTS_DIR;
use crate::summary::{MAX_ARTIFACT_KEY_BYTES, MAX_ARTIFACT_TYPE_BYTES};
use crate::vault::owned_frontmatter;

/// Reads generated artifact Markdown only at its exact library-relative
/// locator. Summary events also generate files, so require recorded activity.
pub(super) fn read_metadata(
    path: &Path,
    metadata: &str,
    body: &str,
    bytes: &[u8],
) -> Option<(String, String)> {
    let block = metadata
        .strip_prefix("brauser:\n")
        .or_else(|| metadata.split_once("\nbrauser:\n").map(|(_, block)| block))?;
    let block = || block.lines().take_while(|line| line.starts_with("  "));
    let field = |name| unique_field(block(), name);
    let id: String = serde_json::from_str(field("  artifact_id: ")?).ok()?;
    let artifact_type: String = serde_json::from_str(field("  type: ")?).ok()?;
    if id.is_empty()
        || id.len() > MAX_ARTIFACT_KEY_BYTES
        || artifact_type.is_empty()
        || artifact_type.len() > MAX_ARTIFACT_TYPE_BYTES
        || !owned_frontmatter(bytes, "artifact", &[("artifact_id", &id)], &[])
    {
        return None;
    }

    let is_positive = |name| {
        field(name)
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0)
            > 0
    };
    let has_activity = [
        "  opens: ",
        "  days_opened: ",
        "  focused_min: ",
        "  background_min: ",
    ]
    .into_iter()
    .any(is_positive)
        || field("  last_mode: ")
            .and_then(|mode| serde_json::from_str::<String>(mode).ok())
            .is_some_and(|mode| !mode.is_empty());
    if !has_activity && !has_activity_rollup(body) {
        return None;
    }

    let source: String = serde_json::from_str(unique_field(metadata.lines(), "url: ")?).ok()?;
    let url = url::Url::parse(&source).ok()?;
    if source.len() > 8192
        || !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let expected = artifact_file(ARTIFACTS_DIR, &id, &artifact_type, url.host_str()?);
    if expected.strip_prefix(ARTIFACTS_DIR).ok()? != path {
        return None;
    }
    let title = unique_field(metadata.lines(), "title: ")
        .and_then(|value| serde_json::from_str(value).ok())
        .unwrap_or_default();
    Some((source, title))
}

/// The old frontmatter rounded focus and background time down to whole
/// minutes. The generated timeline still has a dated rollup for short activity.
fn has_activity_rollup(body: &str) -> bool {
    let Some((_, timeline)) = body.split_once("\n## Timeline\n\n") else {
        return false;
    };
    timeline
        .lines()
        .map_while(|line| line.strip_prefix("- "))
        .any(|line| {
            line.split_once(" · ").is_some_and(|(period, _)| {
                // The rollup's period is a day, ISO week or month. A summary
                // line includes a time after its day.
                (7..=10).contains(&period.len())
                    && period.as_bytes()[..4].iter().all(u8::is_ascii_digit)
                    && period
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || matches!(byte, b'-' | b'W'))
            })
        })
}

fn unique_field<'a>(lines: impl Iterator<Item = &'a str>, prefix: &str) -> Option<&'a str> {
    let mut values = lines.filter_map(|line| line.strip_prefix(prefix));
    let value = values.next()?;
    values.next().is_none().then_some(value)
}
