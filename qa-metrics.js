/**
 * linear-qa-metrics.js
 */

const fs = require('fs');
const path = require('path');

const LINEAR_API = 'https://api.linear.app/graphql';
const API_KEY = process.env.LINEAR_API_KEY;
if (!API_KEY) {
  console.error('ERROR: set LINEAR_API_KEY environment variable and re-run.');
  process.exit(1);
}

const CONFIG = {
  closedStates: ['Done', 'Closed', 'Completed'],
  bugLabels: ['bug', 'defect', 'production-bug'],
  pageSize: 100,
};

async function graphqlFetch(query, variables = {}) {
  const res = await fetch(LINEAR_API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: API_KEY,
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors) {
    const code = json.errors[0]?.extensions?.code;
    if (code === 'RATELIMITED') {
      throw new Error('RATE_LIMITED');
    }
    throw new Error(JSON.stringify(json.errors, null, 2));
  }
  return json.data;
}

async function getMyUserId() {
  const query = `
    query {
      users(filter: { email: { eq: "adelina.voropai@codeandcakes.com" } }) {
        nodes { id }
      }
    }`;
  const data = await graphqlFetch(query);
  if (!data.users.nodes.length) {
    throw new Error('User with given email not found');
  }
  return data.users.nodes[0].id;
}

async function fetchAllIssues(filter = null) {
  const all = [];
  let hasNext = true;
  let after = null;
  const pageSize = CONFIG.pageSize;

  const query = `
    query Issues($first: Int!, $after: String, $filter: IssueFilter) {
      issues(first: $first, after: $after, filter: $filter) {
        edges {
          cursor
          node {
            id
            title
            state { name }
            labels { nodes { name } }
            createdAt
            completedAt
            creator { id }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }`;

  while (hasNext) {
    try {
      const vars = { first: pageSize, after, filter };
      const data = await graphqlFetch(query, vars);
      const edges = data.issues.edges;
      for (const e of edges) all.push(e.node);
      hasNext = data.issues.pageInfo.hasNextPage;
      after = data.issues.pageInfo.endCursor;
      await new Promise((r) => setTimeout(r, 200));
    } catch (err) {
      if (err.message === 'RATE_LIMITED') {
        console.warn('Rate limited by Linear API. Backing off 5s...');
        await new Promise((r) => setTimeout(r, 5000));
        continue;
      }
      throw err;
    }
  }
  return all;
}

function isClosed(issue) {
  return CONFIG.closedStates.includes(issue.state?.name || '');
}

function countByState(issues) {
  const counts = {};
  for (const i of issues) {
    const st = i.state?.name || 'Unknown';
    counts[st] = (counts[st] || 0) + 1;
  }
  return counts;
}

function groupByWeek(issues) {
  if (!issues.length) return {};

  issues.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  const startDate = new Date(issues[0].createdAt);
  startDate.setUTCHours(0, 0, 0, 0);

  const weeksCount = {};
  for (const i of issues) {
    const created = new Date(i.createdAt);
    const diffDays = Math.floor((created - startDate) / (1000 * 60 * 60 * 24));
    const weekNum = Math.floor(diffDays / 7) + 1;
    const weekLabel = `Week ${weekNum}`;
    weeksCount[weekLabel] = (weeksCount[weekLabel] || 0) + 1;
  }
  return weeksCount;
}

function computeMTTR(issues) {
  const closed = issues.filter((i) => isClosed(i) && i.completedAt && i.createdAt);
  if (!closed.length) return null;

  const totalMs = closed.reduce((acc, cur) => acc + (new Date(cur.completedAt) - new Date(cur.createdAt)), 0);
  return totalMs / closed.length / (1000 * 60 * 60 * 24);
}

function computeMetrics(myIssues, allIssues) {
  const totalTasks = allIssues.length;

  const bugIssues = myIssues.filter((i) => {
    const labelsLower = (i.labels?.nodes || []).map((l) => l.name.toLowerCase());
    return labelsLower.some((l) => CONFIG.bugLabels.includes(l));
  });
  const bugCount = myIssues.length;

  const mttrDays = computeMTTR(allIssues);
  const weeklyCounts = groupByWeek(allIssues);
  const bugStatesCount = countByState(myIssues);
  const allStatesCount = countByState(allIssues);

  return {
    totalTasks,
    bugCount,
    mttrDays: mttrDays ? +mttrDays.toFixed(2) : null,
    weeklyCounts,
    bugStatesCount,
    allStatesCount,
  };
}

function renderHtmlReport(report) {
  const now = new Date().toISOString();
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>QA Metrics Report</title>
<style>
  body { font-family: Arial, Helvetica, sans-serif; padding: 20px; background: #fafafa; color: #333; }
  h1, h2, h3 { color: #222; }
  .card {
    border-radius: 8px;
    padding: 20px;
    margin: 15px 0;
    background: #fff;
    box-shadow: 0 0 10px rgba(0,0,0,0.05);
  }
  canvas {
    max-width: 100%;
    width: 350px !important;
    height: 350px !important;
    display: block;
    margin: 0 auto;
  }
</style>
</head>
<body>
  <h1>QA Metrics Report</h1>
  <p>Generated at: ${now}</p>

  <div class="card">
    <h2>Summary</h2>
    <p><strong>Total tasks:</strong> ${report.totalTasks}</p>
    <p><strong>Bug count:</strong> ${report.bugCount}</p>
    <p><strong>Mean time to resolve (MTTR):</strong> ${report.mttrDays === null ? 'N/A' : report.mttrDays + ' days'}</p>
  </div>

  <div class="card">
    <h2>Task Status Distribution</h2>
    <canvas id="allStatesChart"></canvas>
    <script type="application/json" id="allStatesData">${JSON.stringify(report.allStatesCount)}</script>
  </div>

  <div class="card">
    <h2>Bug Status Distribution </h2>
    <canvas id="bugStatesChart"></canvas>
    <script type="application/json" id="bugStatesData">${JSON.stringify(report.bugStatesCount)}</script>
  </div>

  <div class="card">
    <h2>Tasks Created Per Week</h2>
    <canvas id="weeklyChart"></canvas>
    <script type="application/json" id="weeklyData">${JSON.stringify(report.weeklyCounts)}</script>
  </div>

  <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>

  <script>
    function renderPieChart(ctx, labels, data, colors) {
      return new Chart(ctx, {
        type: 'doughnut',
        data: { labels: labels, datasets: [{ data: data, backgroundColor: colors, borderWidth: 1 }] },
        options: {
          responsive: true,
          maintainAspectRatio: true,
          aspectRatio: 1,
          cutout: '40%',
          plugins: {
            legend: { position: 'bottom' },
            tooltip: { enabled: true },
          },
        },
      });
    }

    function renderBarChart(ctx, labels, data, color) {
      return new Chart(ctx, {
        type: 'bar',
        data: { labels: labels, datasets: [{ label: 'Tasks created', data: data, backgroundColor: color }] },
        options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true, precision: 0 } }, plugins: { legend: { display: false }, tooltip: { enabled: true } } },
      });
    }

    window.addEventListener('DOMContentLoaded', () => {
      const allStates = JSON.parse(document.getElementById('allStatesData').textContent);
      const bugStates = JSON.parse(document.getElementById('bugStatesData').textContent);
      const weeklyCounts = JSON.parse(document.getElementById('weeklyData').textContent);

      const colors = ['#3498db','#e74c3c','#f39c12','#2ecc71','#9b59b6','#34495e','#e67e22','#1abc9c','#d35400','#27ae60'];

      renderPieChart(document.getElementById('allStatesChart').getContext('2d'), Object.keys(allStates), Object.values(allStates), colors);
      renderPieChart(document.getElementById('bugStatesChart').getContext('2d'), Object.keys(bugStates), Object.values(bugStates), colors);

      const sortedWeeks = Object.keys(weeklyCounts).sort((a,b) => parseInt(a.split(' ')[1]) - parseInt(b.split(' ')[1]));
      const weekCountsSorted = sortedWeeks.map(w => weeklyCounts[w]);
      renderBarChart(document.getElementById('weeklyChart').getContext('2d'), sortedWeeks, weekCountsSorted, '#2980b9');
    });
  </script>
</body>
</html>`;
}

async function main() {
  try {
    console.log('Fetching my user ID...');
    const myUserId = await getMyUserId();
    console.log('My user ID:', myUserId);

    console.log('Fetching issues created by me...');
    const myIssues = await fetchAllIssues({ creator: { id: { eq: myUserId } } });
    console.log(`Fetched ${myIssues.length} issues created by me.`);

    console.log('Fetching all issues...');
    const allIssues = await fetchAllIssues();
    console.log(`Fetched total ${allIssues.length} issues.`);

    const metrics = computeMetrics(myIssues, allIssues);

    const outDir = path.resolve(process.cwd(), 'reports');
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const jsonPath = path.join(outDir, `report-${ts}.json`);
    const htmlPath = path.join(outDir, `report-${ts}.html`);
    fs.writeFileSync(jsonPath, JSON.stringify(metrics, null, 2));
    fs.writeFileSync
    fs.writeFileSync(jsonPath, JSON.stringify(metrics, null, 2));
    fs.writeFileSync(htmlPath, renderHtmlReport(metrics));

    console.log(`Report saved:`);
    console.log(`- JSON: ${jsonPath}`);
    console.log(`- HTML: ${htmlPath}`);
  } catch (err) {
    console.error('ERROR:', err);
  }
}

main();






