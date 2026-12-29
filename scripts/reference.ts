// Optional reproducible MyGo reference. No Go dependency in the Rust app or
// its build. Keep the reference checkout and its toolchain outside the app.
import { mkdirSync, mkdtempSync } from "node:fs";
import { resolve } from "node:path";

export const baseline = "6aeabb51a14065025997399a0c43942fab23dbba";
export function command(cwd:string,...cmd:string[]){
  const result=Bun.spawnSync(cmd,{cwd,stdout:"inherit",stderr:"inherit",env:{
    ...process.env, GOFLAGS:"-buildvcs=false", IRIS_NSH:"",IRIS_UPDATE_PUBLIC_KEY:"",
    MACOS_SIGNING_IDENTITY:"", NOTARY_KEYCHAIN:"",IRIS_NSH_UPDATE_URL:"",IRIS_NSH_UPDATE_PUBLIC_KEY:"",
    GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1",
  }});
  if(result.exitCode!==0)throw new Error(cmd[0]+" failed");
}
export function reference(dir:string){
  const path=resolve(dir,"mygo");
  mkdirSync(path);
  command(".","git","archive","-o",resolve(dir,"base.tar"),baseline);
  command(path,"tar","xf",resolve(dir,"base.tar"));
  command(path,"bun","install","--frozen-lockfile");
  return path;
}
if(import.meta.main){
  const [action,...options]=Bun.argv.slice(2);
  if(!["build:app","bench:iris","test"].includes(action!)) throw Error("Expected a reference task");
  mkdirSync("benchmarks/out",{recursive:true});
  const path=reference(mkdtempSync(resolve("benchmarks/out/reference-")));
  if(action==="test")command(path,"go","test","./...");
  else command(path,"bun","run",action!,...options);
  console.log(path);
}
