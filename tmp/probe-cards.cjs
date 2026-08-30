const fs = require("fs");
const cookie = fs.readFileSync(__dirname + "/cookie.txt", "utf8").trim();
(async () => {
  const res = await fetch("http://localhost:3001/sessions", {
    headers: { Cookie: cookie },
    redirect: "manual",
    signal: AbortSignal.timeout(120000),
  });
  const html = await res.text();
  // find all occurrences of Day 4 Attendance
  let idx = -1;
  const positions = [];
  while ((idx = html.indexOf("Day 4 Attendance", idx + 1)) !== -1)
    positions.push(idx);
  console.log("occurrences:", positions.length);
  if (positions.length) {
    const seg = html
      .slice(positions[positions.length - 1], positions[positions.length - 1] + 2500)
      .replace(/\s+/g, " ");
    console.log(seg);
  }
})();
