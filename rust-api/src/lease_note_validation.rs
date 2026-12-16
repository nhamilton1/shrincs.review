//! User-facing validation for lease note text (protocol 5.6 accepts "content", with "text" as an alias).
//! Mirrors api/src/lease-note-validation.ts without changing note storage or lease state handling.
use crate::{js, util::{Object, Res, invalid}};
use serde_json::Value;

const KNOWN_FIELDS: [&str; 6] = ["type", "content", "text", "agent", "guardrail_encountered", "guardrail_note"];
const TEXT_HINT: &str = "send the note text in \"content\" (\"text\" is accepted as an alias)";

fn note_text(body: &Object) -> Option<&Value> {
    body.get("content").filter(|v| !v.is_null()).or_else(|| body.get("text").filter(|v| !v.is_null()))
}

pub fn validate_note_text(body: &Object) -> Res<()> {
    match note_text(body) {
        Some(Value::String(text)) if !js::trim(text).is_empty() => Ok(()),
        Some(Value::String(_)) => invalid(format!("\"content\" must be a non-empty string: {TEXT_HINT}")),
        Some(_) => invalid(format!("note text must be a string: {TEXT_HINT}")),
        None => {
            if let Some(field) = body.keys().find(|key| !KNOWN_FIELDS.contains(&key.as_str())) {
                return invalid(format!("unknown field \"{field}\"; {TEXT_HINT}"));
            }
            invalid(format!("missing note text: {TEXT_HINT}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::Error;
    use serde_json::json;

    fn reason(value: Value) -> String {
        let err = validate_note_text(value.as_object().unwrap()).unwrap_err();
        let Error::Api(api) = err else { panic!("expected api error") };
        api.reason.clone().expect("reason")
    }

    #[test]
    fn unknown_and_missing_fields_are_actionable() {
        let unknown = reason(json!({ "type": "approach", "note": "Investigating." }));
        assert!(unknown.contains("unknown field \"note\""), "{unknown}");
        assert!(unknown.contains("\"content\"") && unknown.contains("\"text\""), "{unknown}");
        let missing = reason(json!({ "type": "approach" }));
        assert!(missing.contains("missing note text") && missing.contains("\"content\""), "{missing}");
        let blank = reason(json!({ "type": "progress", "content": " \n\t" }));
        assert!(blank.contains("non-empty string") && blank.contains("\"content\""), "{blank}");
        let wrong = reason(json!({ "type": "progress", "text": 7 }));
        assert!(wrong.contains("must be a string") && wrong.contains("\"text\""), "{wrong}");
    }

    #[test]
    fn documented_content_and_text_are_accepted() {
        assert!(validate_note_text(json!({ "type": "approach", "content": "Reading the verifier first." }).as_object().unwrap()).is_ok());
        assert!(validate_note_text(json!({ "type": "approach", "text": "Reading the verifier first." }).as_object().unwrap()).is_ok());
        assert!(validate_note_text(json!({ "type": "approach", "content": null, "text": "Fallback alias." }).as_object().unwrap()).is_ok());
    }
}
