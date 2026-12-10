// Checks that the dashboard page's JavaScript parses (it lives inside a
// template string in worker.js, so a normal syntax check can't see it).
// Run: node tests/check_dashboard.mjs
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../dashboard/worker.js", import.meta.url), "utf8");
const marker = "const PAGE = `";
const raw = src.slice(src.indexOf(marker) + marker.length, src.lastIndexOf("`;"));
if (raw.includes("`") || raw.includes("${")) throw new Error("backtick or ${ inside PAGE");
const page = new Function("return `" + raw + "`;")();
const script = page.slice(page.indexOf("<script>") + "<script>".length, page.lastIndexOf("</script>"));
new Function(script); // throws a SyntaxError if the page script is broken
console.log("dashboard page script parses (" + script.length + " characters)");
