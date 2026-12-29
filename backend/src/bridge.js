// Compatibility implementation of the JavaScript API consumed by src/mygo.ts.
// NSH installs this WKUserScript before the application's ES modules, main frame only.
(() => {
  if (location.href.split("#")[0] !== "__IRIS_URL__" || self !== top) return;
  const secret = "__IRIS_CHANNEL__";
  const send = window.webkit.messageHandlers.nsh.postMessage.bind(window.webkit.messageHandlers.nsh);
  const pending = new Map();
  const listeners = new Map();
  let serial = 0;
  const emit = (event, payload) => {
    for (const listener of [...(listeners.get(event) ?? [])]) {
      try { listener(payload); } catch (err) { console.error(err); }
    }
  };
  const on = (event, listener) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    const subscribers = listeners.get(event);
    subscribers.add(listener);
    return () => subscribers.delete(listener);
  };
  const callWith = (method, args, options) => new Promise((resolve, reject) => {
    if(method==="AppService.SetLocale" && args[0]==="auto") args=[/^zh/i.test(navigator.language)?"zh-CN":"en"];
    const signal = options?.signal;
    if (signal?.aborted) return reject(signal.reason);
    const id = ++serial;
    const cancel = () => {
      if (!pending.delete(id)) return;
      reject(signal.reason);
      send(JSON.stringify({secret,cancel:id}));
    };
    const frame = JSON.stringify({secret,id,method,args});
    pending.set(id, {resolve,reject,clear:()=>signal?.removeEventListener("abort",cancel)});
    signal?.addEventListener("abort",cancel,{once:true});
    try { send(frame); } catch (err) { pending.delete(id); signal?.removeEventListener("abort",cancel); reject(err); }
  });
  const call = (method,...args) => callWith(method,args);
  Object.defineProperty(window, "__irisReceive", {value: (key, frame) => {
    if (key !== secret) return;
    if (frame.transfer) {
      fetch("iris-reply://data/" + frame.transfer, {cache:"no-store"})
        .then(r=>r.json())
        .then(reply=>window.__irisReceive(key,reply))
        .catch(()=>window.__irisReceive(key,{id:frame.id,error:"Unable to read native reply"}));
      return;
    }
    if (frame.event) return emit(frame.event,frame.payload);
    const job = pending.get(frame.id);
    if (!job) return;
    pending.delete(frame.id);
    job.clear();
    if (frame.error) job.reject(Object.assign(new Error(frame.error),{name:"CallError"}));
    else job.resolve(frame.result);
  }});
  const locale = navigator.language || "en";
  Object.defineProperty(window, "mygo", {value: Object.freeze({
    call, callWith, on, locale, dir:"ltr",
    once(name, fn) { const off=on(name,value=>{ off(); fn(value); });return off; },
    window: {close:()=>call("Window.Close")},
  })});
  // React decides whether a link is internal. Handle only untouched web links.
  window.addEventListener("click", event=>{
    if (!event.isTrusted || event.defaultPrevented) return;
    const anchor=event.target.closest?.("a[href]");
    if(!anchor || !/^(https?:|mailto:)/i.test(anchor.href)) return;
    event.preventDefault();
    void call("AppService.OpenExternalURL",anchor.href).catch(console.error);
  });
  // Preserve the original CSS titlebar and interactive exclusions.
  document.addEventListener("mousedown", event => {
    if (!event.isTrusted || event.button!==0 || !(event.target instanceof Element)) return;
    if (getComputedStyle(event.target).getPropertyValue("--app-region").trim()==="drag" &&
        !event.target.closest("button,a,input,textarea,select,.no-drag,[role=button]")) {
      void call("Window.Drag",event.detail);
    }
  },true);
})();
