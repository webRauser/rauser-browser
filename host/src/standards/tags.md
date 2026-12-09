# Default tag rules

Summaries group named tags under technologies, products, people, and companies.
Each group starts empty and takes names supported by the artifact.
The host applies the same count and character limits to all four groups.
Saved summaries keep the original names in `tag_groups` and the body.
For the flat `tags` list, the host prefixes each supported name with its group and joins words with hyphens.
It includes names made of letters, numbers, underscores, and hyphens after joining words, and keeps one entry per case-insensitive tag.

```json
{
  "instruction": "Tag lists may be empty. Use names as the artifact writes them. For people, use names and omit email addresses.",
  "max_per_group": 32,
  "max_chars": 128
}
```
