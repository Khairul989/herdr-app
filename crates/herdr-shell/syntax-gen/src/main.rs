//! Writes ../assets/syntaxes.bin: two-face's syntaxes (Dart, Kotlin, Swift, ...) followed by
//! syntect's own, in the dump format of the syntect revision herdr-shell pins. That revision
//! cannot read two-face's dump. Lookups take the last match, so syntect's own syntaxes win.
//! Rerun after changing either version: `cargo run --locked -- ../assets/syntaxes.bin`.
//! Once a two-face release uses the same syntect, depend on it directly and delete this.
use serde_json::{Value, json};
use syntect::parsing::{SyntaxDefinition, SyntaxSet, SyntaxSetBuilder};

/// syntect 5.3.0's JSON shape to the pinned revision's.
fn convert(v: &mut Value) {
    match v {
        Value::Array(a) => a.iter_mut().for_each(convert),
        Value::Object(o) => {
            if let Some(op) = o.get_mut("operation") {
                *op = match op.take() {
                    Value::String(s) if s == "Pop" => json!({"Pop": 1}),
                    Value::Object(m) if m.contains_key("Push") => json!({"Push": {"ctx_refs": m["Push"], "pop_count": 0}}),
                    Value::Object(m) if m.contains_key("Set") => json!({"Set": {"ctx_refs": m["Set"], "pop_count": 1}}),
                    other => {
                        assert_eq!(other, "None");
                        other
                    }
                };
            }
            o.values_mut().for_each(convert);
        }
        _ => {}
    }
}

/// Linked contexts name their syntax by position, which moves when sets are joined.
fn shift(v: &mut Value, by: usize) {
    match v {
        Value::Array(a) => a.iter_mut().for_each(|v| shift(v, by)),
        Value::Object(o) => {
            if let Some(index) = o.get_mut("syntax_index") {
                *index = json!(index.as_u64().unwrap() as usize + by);
            }
            o.values_mut().for_each(|v| shift(v, by));
        }
        _ => {}
    }
}

fn main() {
    let out = std::env::args().nth(1).expect("output path");
    let extra = two_face::syntax::extra_newlines().into_builder();
    let own = SyntaxSet::load_defaults_newlines().into_builder();
    let mut joined = SyntaxSetBuilder::new();
    for syntax in extra.syntaxes() {
        let mut v = serde_json::to_value(syntax).unwrap();
        convert(&mut v);
        v["extends"] = json!([]);
        v["version"] = json!(1);
        joined.add(serde_json::from_value::<SyntaxDefinition>(v).unwrap());
    }
    for syntax in own.syntaxes() {
        let mut v = serde_json::to_value(syntax).unwrap();
        shift(&mut v, extra.syntaxes().len());
        joined.add(serde_json::from_value::<SyntaxDefinition>(v).unwrap());
    }
    let set = joined.build();
    syntect::dumps::dump_to_uncompressed_file(&set, &out).unwrap();
    println!("wrote {} syntaxes to {out}", set.syntaxes().len());
}
