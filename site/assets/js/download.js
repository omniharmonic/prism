// Download page: "What do you want to use?" shows only the steps for the chosen apps. Nothing is
// stored or sent; the choice is in the address (?for=comms,omni), so a link can carry it. Without
// this script the page shows every app and every step.
(function () {
  "use strict";
  var pick = document.querySelector("[data-pick]");
  if (!pick) return;
  var APPS = ["prism", "comms", "omni", "minutes"];
  var LINE = "curl -fsSL https://prism.pub/install.sh | bash";
  var boxes = Array.prototype.slice.call(pick.querySelectorAll("input"));
  var parts = Array.prototype.slice.call(document.querySelectorAll("[data-for]"));
  var install = document.querySelector("[data-install]");
  var says = pick.querySelector("[data-pick-says]");

  function show(chosen) {
    var all = chosen.length === 0;
    parts.forEach(function (el) {
      var apps = el.getAttribute("data-for").split(" ");
      el.hidden = !all && !apps.some(function (a) { return chosen.indexOf(a) !== -1; });
    });
    install.textContent = all ? LINE : LINE + " -s -- --for " + chosen.join(",");
    says.textContent = all
      ? "Nothing chosen yet, so every step is shown."
      : chosen.length === 1 && chosen[0] === "minutes"
        ? "Minutes works on its own: get the app and you are done."
        : "Below are only the steps you need, in order.";
  }
  function chosen() {
    return boxes.filter(function (b) { return b.checked; }).map(function (b) { return b.value; });
  }

  var asked = (new URLSearchParams(location.search).get("for") || "").toLowerCase().split(",");
  boxes.forEach(function (b) {
    b.checked = APPS.indexOf(b.value) !== -1 && asked.indexOf(b.value) !== -1;
    b.addEventListener("change", function () {
      var c = chosen();
      show(c);
      history.replaceState(null, "", location.pathname + (c.length ? "?for=" + c.join(",") : "") + location.hash);
    });
  });
  pick.hidden = false;
  show(chosen());
  // The page got shorter: go again to the place the link named.
  if (location.hash.length > 1) {
    var at = document.getElementById(location.hash.slice(1));
    if (at && !at.hidden) at.scrollIntoView({ behavior: "instant" });
  }
})();
