// Served at /page.js. A published page opts in with
//   <script src="/page.js"></script>
// and gets `htmlbin.respond()` and `htmlbin.data()`.
//
// Published pages have an opaque origin and can't call htmlbin directly, so
// this only posts messages to the viewer around the page. The viewer
// (src/views/viewer.ts) makes the actual request.

export const PAGE_SCRIPT = `(function () {
  var next = 0, waiting = {};
  function fail(code, message) {
    var e = new Error(message); e.code = code; return e;
  }
  function ask(msg) {
    return new Promise(function (resolve, reject) {
      if (window.parent === window)
        return reject(fail("open_in_viewer", "Open this page at its /p/ link to use live features."));
      var id = ++next;
      var timer = setTimeout(function () {
        delete waiting[id]; reject(fail("timeout", "No answer. Try again."));
      }, 20000);
      waiting[id] = { resolve: resolve, reject: reject, timer: timer };
      msg.htmlbin = 1; msg.id = id;
      window.parent.postMessage(msg, "*");
    });
  }
  window.addEventListener("message", function (e) {
    var m = e.data;
    if (e.source !== window.parent || !m || m.htmlbin !== 1) return;
    var w = waiting[m.id];
    if (!w) return;
    clearTimeout(w.timer); delete waiting[m.id];
    if (m.error) w.reject(fail(m.error.code, m.error.message));
    else w.resolve(m.result);
  });
  window.htmlbin = {
    respond: function (data) { return ask({ type: "respond", data: data }); },
    data: function (name, params) { return ask({ type: "data", name: name, params: params || {} }); }
  };
  // <form data-htmlbin-respond> works without any script of its own.
  document.addEventListener("submit", function (e) {
    var form = e.target;
    if (!form.matches || !form.matches("form[data-htmlbin-respond]")) return;
    e.preventDefault();
    var data = {}, status = form.querySelector("[data-htmlbin-status]");
    new FormData(form, e.submitter).forEach(function (v, k) {
      if (typeof v !== "string" || v === "") return;
      data[k] = k in data ? data[k] + ", " + v : v;
    });
    var button = e.submitter;
    if (button) button.disabled = true;
    if (status) status.textContent = "Sending\\u2026";
    window.htmlbin.respond(data).then(function () {
      if (status) status.textContent = "Sent. Thank you.";
      form.reset();
      form.dispatchEvent(new CustomEvent("htmlbin:sent", { bubbles: true }));
    }, function (err) {
      if (status) status.textContent = err.message;
      form.dispatchEvent(new CustomEvent("htmlbin:error", { bubbles: true, detail: err }));
    }).then(function () { if (button) button.disabled = false; });
  });
})();
`;
