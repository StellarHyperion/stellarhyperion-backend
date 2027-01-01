import fs from "node:fs";

const input = process.argv[2] || "test-results.json";
const output = process.argv[3] || "slow-test-report.txt";
let reportText;

if (!fs.existsSync(input)) {
  reportText = "No Vitest JSON report found; slow-test timing report skipped.";
} else {
  const report = JSON.parse(fs.readFileSync(input, "utf8"));
  const tests = [];

  for (const file of report.testResults || []) {
    for (const assertion of file.assertionResults || []) {
      if (typeof assertion.duration === "number") {
        tests.push({
          suite: file.name,
          title: [...(assertion.ancestorTitles || []), assertion.title].join(" > "),
          duration: assertion.duration,
          status: assertion.status,
        });
      }
    }
  }

  tests.sort((a, b) => b.duration - a.duration);
  const tenLongest = tests.slice(0, 10);

  reportText = [
    "Slow test report (informational)",
    ...tenLongest.map(
      (test) => `${test.duration.toFixed(0)}ms | ${test.status} | ${test.suite} | ${test.title}`,
    ),
  ].join("\n");
}

fs.writeFileSync(output, `${reportText}\n`);
console.log(reportText);
