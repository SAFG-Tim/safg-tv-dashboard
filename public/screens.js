// Shared helpers for the office screens. ES5 only (Fire Stick WebView), no libraries.
(function () {
  var MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  var S = {};

  S.esc = function (v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };
  // "2026-12-10" -> "Dec 10"
  S.day = function (iso) {
    if (!iso) return "–";
    var p = String(iso).slice(0, 10).split("-");
    return MONTHS[Number(p[1]) - 1] + " " + Number(p[2]);
  };
  // "2026-12-15T05:12" (New York wall clock) -> "5:12 AM"
  S.clock = function (iso) {
    var t = String(iso).slice(11, 16).split(":"), h = Number(t[0]);
    return (h % 12 || 12) + ":" + t[1] + (h < 12 ? " AM" : " PM");
  };
  S.qty = function (n) {
    if (n == null) return "–";
    return String(Math.round(Number(n) * 100) / 100);
  };
  // "Dakeem Mcmichael" -> "Dakeem M."
  S.shortName = function (n) {
    var p = String(n || "").trim().split(/\s+/);
    return p.length > 1 ? p[0] + " " + p[p.length - 1].charAt(0) + "." : p[0] || "–";
  };
  S.nyTime = function (d) {
    return d.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
  };

  // Fill a .list with rows; if they don't fit, repeat them and scroll in a loop.
  // Only redraws when the rows changed, so the scroll doesn't jump every minute.
  S.fill = function (listEl, html, secondsPerRow) {
    if (listEl.getAttribute("data-html") === html) return;
    listEl.setAttribute("data-html", html);
    listEl.innerHTML = '<div class="track">' + html + "</div>";
    var track = listEl.firstChild;
    if (track.offsetHeight > listEl.clientHeight + 2) {
      var rows = track.children.length;
      track.innerHTML = html + '<div class="gap"></div>' + html + '<div class="gap"></div>';
      track.className = "track looping";
      track.style.animationDuration = Math.max(10, rows * (secondsPerRow || 2.5)) + "s";
    }
  };

  // Poll /api/screen/<name> every 60s; keep the last good data when a fetch fails.
  S.start = function (name, render) {
    var last = null;
    function meta(d) {
      var m = document.getElementById("meta");
      var parts = [];
      if (d.demo) parts.push('<span class="pill amb">Sample data</span>');
      if (d.stale) parts.push('<span class="stale">Showing earlier data</span>');
      parts.push("<span>Updated " + (d.syncedAt ? S.esc(S.nyTime(new Date(d.syncedAt))) : "–") + "</span>");
      m.innerHTML = parts.join("");
    }
    function load() {
      var x = new XMLHttpRequest();
      x.open("GET", "/api/screen/" + name, true);
      x.timeout = 45000;
      x.onload = function () {
        if (x.status !== 200) return fail();
        try { var d = JSON.parse(x.responseText); } catch (e) { return fail(); }
        last = d;
        document.getElementById("error").style.display = "none";
        meta(d);
        render(d);
      };
      x.onerror = x.ontimeout = fail;
      x.send();
    }
    function fail() {
      if (last) { last.stale = true; meta(last); return; }
      document.getElementById("error").style.display = "flex";
    }
    load();
    setInterval(load, 60000);
    setTimeout(function () { location.reload(); }, 6 * 3600 * 1000);
  };

  window.SAFG = S;
})();
