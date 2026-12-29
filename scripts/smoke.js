// Injected only into the probe executable's private sample profile.
(async () => {
  const root = __PROFILE__;
  const rpc = (method, ...args) => mygo.call("AppService." + method, ...args);
  const assert = (ok, message) => {if (!ok) throw Error(message)};
  const errors = [];
  window.addEventListener("error", e => errors.push(String(e.message)));
  window.addEventListener("unhandledrejection", e => errors.push(String(e.reason)));
  const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));
  const wait = async (predicate,message) => {
    for (let i=0;i<250;i++){const result=predicate();if(result) return result;await sleep(40);}
    throw Error(message);
  };
  const query = css=>document.querySelector(css);
  const until = css=>wait(()=>query(css),"Missing "+css);
  const visible = () => document.body?.innerText ?? "";
  const logs = [];
  mygo.on("agent:log", e=>logs.push(e));
  try {
    localStorage.setItem("iris:settings", JSON.stringify({language:"en"}));
    const demo=await until(".welcome-actions button:not(.btn-primary)");
    demo.click();
    await until(".tree-file-row");
    const dir = root+"/.iris-rust/demo-vault";
    const recent=await rpc("GetRecentRepos");
    assert(recent[0]?.path===dir,"Wrong repository");
    const info=await rpc("OpenRepo",dir);
    assert(info.isGitRepo && info.path===dir && !info.hasRemote, "Unsafe demo location");
    const row = file=>[...document.querySelectorAll(".tree-file-row")].find(b=>b.textContent.includes(file));
    row("README.md").click();
    await until("article.markdown-prose h1");
    const button = await wait(()=>[...document.querySelectorAll(".topbar button")].find(b=>b.title.includes("Markdown")),"Edit button");
    button.click();
    const editor=await until(".cm-editor-host .cm-content");
    editor.focus();
    await sleep(150);
    assert(document.execCommand("insertText",false,"IRIS-DISK-OK "),"CodeMirror did not accept the test edit");
    row("Product roadmap.md").click();
    await wait(()=>query(".tree-file-row.active")?.textContent.includes("Product roadmap"), "Failed to switch away");
    row("README.md").click();
    await wait(()=>query("article.markdown-prose")?.textContent.includes("IRIS-DISK-OK"),"Edit missing on reopen");
    const status='.document-pane-content > .document-scroll[role="status"]';
    const pane = query(".document-pane-content");
    // WebKit can reduce timestamp precision between reads. Check actual
    // document and pane identity instead of comparing timeOrigin floats.
    const originalDocument = document;
    let pageHidden = false;
    const recordPageHide = () => { pageHidden = true; };
    window.addEventListener("pagehide", recordPageHide);
    let blank = false, interactive = false, loadingCount=0;
    const guard = new MutationObserver(() => {
      if (query(status)) loadingCount++;
      if (!pane.querySelector("article.markdown-prose")) blank = true;
      if (pane.getAttribute("aria-busy") === "true" && !pane.inert) interactive=true;
    });
    guard.observe(pane, {subtree:true,childList:true,attributes:true,attributeFilter:["aria-busy"]});
    const waitForChange = (heading, file) => new Promise((resolve,reject)=>{
      const timer = setTimeout(()=>reject(Error("Timeout switching to "+file)),5000);
      const start=performance.now();
      let loading=0;
      const observer=new MutationObserver(()=>{
        if(query(status) && !loading) loading=performance.now();
        const first=query("article.markdown-prose");
        if(first && first.textContent!==heading && first.getBoundingClientRect().height){
           observer.disconnect();
           clearTimeout(timer);
           const doc=first.closest(".document-scroll");
           resolve({layout:performance.now()-start,loading:loading?performance.now()-loading:0,fade:getComputedStyle(doc).animationName});
        }
      });
      observer.observe(pane,{subtree:true,childList:true,characterData:true});
      row(file).click();
    });
    await sleep(300);
    const measurements=[];
    for(let i=0;i<20;i++){
       measurements.push(await waitForChange(query("article.markdown-prose").textContent, i%2?"README.md":"Product roadmap.md"));
       await sleep(35);
    }
    guard.disconnect();
    window.removeEventListener("pagehide", recordPageHide);
    assert(document === originalDocument && !pageHidden, "Document window was reloaded");
    assert(pane.isConnected && pane===query(".document-pane-content"), "Document pane was remounted");
    assert(!blank && !interactive && !loadingCount, "Missing or interactive stale body during file switch");
    assert(measurements.every(m=>m.loading===0 && m.fade==="none"), "Loading or fade on a document switch");
    window.dispatchEvent(new KeyboardEvent("keydown",{key:"k",metaKey:true,bubbles:true,cancelable:true}));
    const search=await until('[role="combobox"]');
    const hasFrames = await Promise.race([new Promise(ok => requestAnimationFrame(() => ok(true))),sleep(1200).then(()=>false)]);
    let focus = "no animation frames";
    if(hasFrames) {
      await wait(()=>document.activeElement===search,"Search focus");
      focus = true;
      search.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
    } else {
      // A locked Mac pauses WebKit frame callbacks, including dialog
      // autofocus. This path requires an explicit local test opt-in.
      assert(__ALLOW_SUSPENDED_FRAMES__, "No WebKit frames for the autofocus check");
      search.closest("dialog").close();
    }
    await rpc("SaveAnnotations",dir,"README.md",[{id:"a",quote:"Iris",from:0,to:4,color:"yellow",comment:"sample"}]);
    assert((await rpc("ReadAnnotations",dir,"README.md"))[0].comment==="sample","Notes");
    assert((await rpc("SearchAll",dir,"roadmap"))[0].path==="Planning/Product roadmap.md","Search");
    assert(await rpc("ResolveWikiLink",dir,"Weekly sync")==="Team notes/Weekly sync.md","Wiki");
    const draft=await rpc("CreateTask",dir,"QA");
    const wt=draft.worktreePath;
    assert(wt.startsWith(root+"/.iris-rust/worktrees/"),"Wrong worktree");
    await rpc("CreateFile",wt,"draft.md","# New file\n");
    assert(!(await rpc("ListFiles",dir)).some(n=>n.name==="draft.md"),"Draft leaked to main");
    const report=await rpc("GetWorktreeStatuses",dir,false);
    assert(report.items.some(w=>w.id===draft.id && w.isDirty),"Draft status");
    assert((await rpc("GetTaskDiff",wt,"main","draft.md")).includes("New file"),"Diff");
    const submitted=await rpc("SubmitTask",dir,draft.id,"Local QA","Local only");
    assert(submitted.committed && !submitted.pushed,"Local submission");
    const history=await rpc("GetFileHistory",wt,"draft.md","main",20);
    assert(history.commits[0].unshared,"History");
    const detail=await rpc("GetCommitDetail",wt,history.commits[0].sha);
    assert(detail.files[0].path==="draft.md","Commit details");
    const lines=await rpc("GetLineHistory",wt,"draft.md",1,1,10);
    assert(lines.commits.length,"Line history");
    const long=("中文😀\r\n").repeat(160000);
    await rpc("WriteFile",wt,"emoji.txt",long);
    assert(await rpc("ReadFile",wt,"emoji.txt")===long,"Large Unicode roundtrip");
    await rpc("ConfigurePlugins",false,false,["codex"]);
    assert((await rpc("CheckProviders")).codex.path===root+"/tools/codex","Live provider blocked");
    await rpc("RunEditAgentWithFocus",draft.id,"codex",wt,"QA",["draft.md","README.md"],"iris-agent");
    await wait(()=>logs.some(e=>e.status==="done"),"Agent completion");
    assert(logs.some(e=>e.chunk.includes("streamed result")),"Agent stream");
    await rpc("RunEditAgent",draft.id,"codex",wt,"QA","draft.md","iris-cancel");
    await wait(()=>logs.some(e=>e.chunk.includes("stoppable")),"Agent running");
    assert(await rpc("StopMergeAgent",draft.id,"edit"),"Stop");
    await wait(()=>logs.some(e=>e.status==="stopped"),"Agent stop event");
    const batch=await rpc("IngestToProject",dir,"codex",{paths:[],blobs:[],urls:[],texts:["inbox sample"],note:"import"});
    await wait(()=>logs.some(e=>e.taskId===batch.task.id && e.status==="done"),"Inbox completion");
    assert((await rpc("ReadFile",batch.task.worktreePath,"inbox/pasted-1.md"))==="inbox sample","Inbox fallback");
    const disabled=await rpc("GetNotionSidebarState").then(()=>false,()=>true);
    assert(disabled,"Source was not gated");
    const fixture=root+"/source";
    const info2=await rpc("OpenRepo",fixture);
    assert(info2.path===fixture && info2.remoteUrl===root+"/remote.git" && info2.hasRemote,"Local-only remote");
    const sync=await rpc("SyncRepo",fixture);
    assert(sync.lastSync.fetched && !sync.lastSync.failed,"Fetch");
    await rpc("WriteFile",fixture,"README.md","Committed");
    const commit=await rpc("CommitMain",fixture,"local test",true);
    assert(commit.committed && commit.pushed && !commit.status.dirty,"Main commit "+JSON.stringify(commit));
    const t=await rpc("CreateTask",fixture,"QA PR");
    await rpc("CreateFile",t.worktreePath,"check.md","approved");
    const res=await rpc("SubmitTask",fixture,t.id,"test","local");
    assert(res.committed && res.pushed && res.hasRemotePr && res.pr.number===987,"PR integration "+JSON.stringify(res));
    const tasks=await rpc("ReconcileTasks",fixture);
    assert(tasks[0].status==="submitted" && tasks[0].pr.state==="OPEN","Reconcile");
    const check=await rpc("GetWorktreeStatuses",fixture,true);
    assert(check.items[0].stage==="pr_open" && check.remoteSynced,"PR status");
    const image = new Image();
    image.src=await rpc("GetFileURL",fixture,"sample.svg");
    await wait(()=>image.naturalWidth===27,"SVG preview");
    const frame=document.createElement("iframe");
    frame.setAttribute("sandbox","allow-scripts allow-forms allow-popups");
    let ok=false;
    window.addEventListener("message",ev=>{if(ev.data==="rendered"&&ev.source===frame.contentWindow)ok=true;});
    frame.src=await rpc("GetFileURL",fixture,"example.html");
    document.body.appendChild(frame);
    await wait(()=>ok,"HTML preview or frame isolation");
    frame.remove();
    await rpc("ConfigurePlugins",true,true,[]);
    for(const provider of ["notion","gdrive"]) {
       const auth=await rpc("GetSourceAuthStatus",provider);
       assert(auth.state==="disconnected","Initial authentication");
    }
    const auth=await rpc("ConfigureGDriveOAuthClient","","test.apps.googleusercontent.com","test-only");
    assert(auth.configured && auth.source==="custom","Drive configure");
    assert((await rpc("ClearGDriveOAuthClient")).source!=="custom","Drive clear");
    const controller=new AbortController();
    const pending=mygo.callWith("AppService.ListFiles",[fixture],{signal:controller.signal});
    controller.abort();
    assert(await pending.then(()=>false,e=>e.name==="AbortError"),"Abort");
    assert(!errors.length,errors.join(" | "));
    await mygo.call("Test.Report",{ok:true, ui:"React / CodeMirror",focus,switches:measurements.length,loading:loadingCount,events:logs.length,head:history.commits[0].shortSha,large:long.length,remote:"local git + mock gh",preview:"SVG and sandboxed HTML",providers:"isolated config",abort:true});
  }catch(error){
    await mygo.call("Test.Report",{ok:false,message:String(error),errors,screen:visible().slice(-440)});
  }
})();
