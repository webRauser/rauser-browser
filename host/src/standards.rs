//! Bundled document standards. Only repository assets enter this reader.

use std::sync::OnceLock;

use serde::{Deserialize, de::DeserializeOwned};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Vocabulary {
    pub labels: Vec<String>,
    pub instruction: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct KeywordRules {
    pub example: String,
    pub instruction: String,
    pub max_items: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TagRules {
    pub instruction: String,
    pub max_per_group: usize,
    pub max_chars: usize,
}

pub(crate) struct Standards {
    pub document_types: Vocabulary,
    pub categories: Vocabulary,
    pub keywords: KeywordRules,
    pub tags: TagRules,
}

pub(crate) fn bundled() -> &'static Standards {
    static STANDARDS: OnceLock<Standards> = OnceLock::new();
    STANDARDS.get_or_init(|| {
        let standards = Standards {
            document_types: read(
                "document-types",
                include_str!("standards/document-types.md"),
            ),
            categories: read("categories", include_str!("standards/categories.md")),
            keywords: read("keyword-rules", include_str!("standards/keyword-rules.md")),
            tags: read("tags", include_str!("standards/tags.md")),
        };
        for line in [
            &standards.document_types.instruction,
            &standards.categories.instruction,
            &standards.keywords.example,
            &standards.keywords.instruction,
            &standards.tags.instruction,
        ] {
            assert!(
                !line.trim().is_empty() && !line.chars().any(char::is_control),
                "bundled standard guidance must be a nonempty line"
            );
        }
        assert!(standards.keywords.max_items > 0, "invalid keyword limit");
        assert!(
            standards.tags.max_per_group > 0 && standards.tags.max_chars > 0,
            "invalid tag limits"
        );
        standards
    })
}

fn read<T: DeserializeOwned>(name: &str, markdown: &str) -> T {
    let (_, block) = markdown
        .split_once("\n```json\n")
        .unwrap_or_else(|| panic!("{name}.md needs a JSON block"));
    let (data, _) = block
        .split_once("\n```\n")
        .unwrap_or_else(|| panic!("{name}.md has an unclosed JSON block"));
    serde_json::from_str(data).unwrap_or_else(|error| panic!("invalid {name}.md: {error}"))
}
