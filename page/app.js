// 入口卡：沙箱 iframe 内无网络，仅根据插件选项推导看板地址（静态展示）。
(function () {
  "use strict";
  var DEFAULT_PORT = "4391";
  function $(s) { return document.querySelector(s); }
  function apply() {
    var port = DEFAULT_PORT;
    var el = $("[data-port]");
    if (el) port = el.getAttribute("data-port") || DEFAULT_PORT;
    var host = (location && location.hostname) || "127.0.0.1";
    var url = "http://" + host + ":" + port + "/";
    var out = $("#dashUrl");
    if (out) out.textContent = url;
  }
  try {
    if (window.magpie && typeof window.magpie.options?.get === "function") {
      Promise.resolve(window.magpie.options.get()).then(function (o) {
        if (o && o.port) {
          var out = $("#dashUrl");
          if (out) out.textContent = "http://" + (location.hostname || "127.0.0.1") + ":" + String(o.port) + "/";
        } else apply();
      }).catch(apply);
    } else apply();
  } catch (e) { apply(); }
})();
