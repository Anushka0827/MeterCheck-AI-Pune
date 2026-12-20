const nav = document.querySelector(".glass");
const menu = document.querySelector("#menu-toggle");
const links = [...document.querySelectorAll("#site-links a")];
const panels = links.map((link) => document.querySelector(link.hash));
function expand(open) {
  menu.setAttribute("aria-expanded", String(open));
  nav.classList.toggle("expanded", open);
}
menu.onclick = () => expand(!nav.classList.contains("expanded"));
document.addEventListener("click", (event) => {
  if (!menu.contains(event.target)) expand(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && nav.classList.contains("expanded")) {
    expand(false);
    menu.focus();
  }
});
function refresh() {
  const top =
    window.innerWidth <= 760
      ? window.innerHeight * 0.52
      : window.innerHeight * 0.42;
  const current = panels.findLastIndex(
    (panel) => panel.getBoundingClientRect().top <= top,
  );
  links.forEach((link, i) => {
    if (i === current) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  });
}
window.addEventListener("scroll", refresh, { passive: true });
window.addEventListener("resize", refresh);
refresh();
