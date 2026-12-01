import fs from "node:fs";

const p =
  process.argv[2] ||
  "E:/project/your-computer/your-computer-ui/src-tauri/target/release/your-computer-ui.exe";
const d = fs.readFileSync(p);
const s = d.toString("latin1");
const re = /https?:\/\/[a-zA-Z0-9._:-]+\/?/g;
const set = new Set();
let m;
while ((m = re.exec(s))) {
  if (/local|tauri|1420/i.test(m[0])) set.add(m[0]);
}
for (const x of set) console.log(x);
const needle = "localhost:1420";
let from = 0;
let n = 0;
while ((from = s.indexOf(needle, from)) !== -1 && n < 5) {
  console.log("--- occurrence", n, "at", from);
  console.log(JSON.stringify(s.slice(Math.max(0, from - 100), from + 120)));
  from += needle.length;
  n += 1;
}
