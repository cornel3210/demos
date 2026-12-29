const menu = document.querySelector(".menu-toggle");
const nav = document.querySelector("#site-nav");
if (menu && nav) {
  menu.addEventListener("click", () => {
    const expanded = menu.getAttribute("aria-expanded") === "true";
    menu.setAttribute("aria-expanded", String(!expanded));
    nav.classList.toggle("is-open", !expanded);
  });
}
