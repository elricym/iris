// The frozen TypeScript client is the contract. Adding or deleting a method
// breaks the exhaustive Rust match until a handler is supplied.
use std::{env, fs, path::PathBuf};
fn main() {
    println!("cargo:rerun-if-changed=../src/mygo.ts");
    let ts = fs::read_to_string("../src/mygo.ts").unwrap();
    let mut names = Vec::new();
    let mut parse = String::new();
    for line in ts.lines().filter(|l| l.contains(": bind<[")) {
        let name = line
            .split_once("(\"AppService.")
            .unwrap()
            .1
            .split('"')
            .next()
            .unwrap();
        let args = line
            .split_once("bind<[")
            .unwrap()
            .1
            .split_once(">(\"AppService.")
            .unwrap()
            .0
            .rsplit_once("], ")
            .unwrap()
            .0;
        let signature: String = args
            .split(", ")
            .filter(|a| !a.is_empty())
            .map(|a| match a {
                "string" => 's',
                "number" => 'n',
                "boolean" => 'b',
                "string[]" => 'S',
                a if a.ends_with("[]") => 'A',
                _ => 'o',
            })
            .collect();
        names.push(name);
        parse.push_str(&format!("{name:?}=>(Self::{name},{signature:?}),\n"));
    }
    assert_eq!(names.len(), 91, "Unexpected Iris service contract");
    let generated=format!("#[derive(Debug, Clone, Copy, Eq, PartialEq)] pub enum Method{{ {} }}
    impl Method {{
      pub fn parse(name:&str,args:&[Value])->Result<Self>{{
        let (op,signature)=match name {{ {parse} _=>bail!(\"Unknown Iris service method\") }};
        if args.len()!=signature.len() || !signature.chars().zip(args).all(|(c,v)|valid(c,v)){{bail!(\"Invalid arguments for {{name}}\")}}
        Ok(op)
      }}
    }}",names.join(","));
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("methods.rs"),
        generated,
    )
    .unwrap();
}
