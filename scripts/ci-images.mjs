import { pathToFileURL } from 'node:url';

export function imageJobs(pr = false) {
  const jobs = [];
  for (const [platform, runner] of [['amd64', 'ubuntu-latest'], ['arm64', 'ubuntu-24.04-arm']]) {
    for (const target of ['core', 'browser']) {
      jobs.push({ platform, runner, target, suite: 'smoke', name: target });
      if (pr) {
        for (const part of ['agents', 'providers']) {
          jobs.push({ platform, runner, target, suite: 'smoke', part, name: target + ' ' + part });
        }
      }
      if (platform === 'amd64') {
        jobs.push({ platform, runner, target, suite: 'lifecycle', name: target + ' lifecycle' });
      }
    }
    const suites = pr
      ? ['skills-light', 'skills-dark', 'updates', 'gateways', 'editor', 'review', 'files-base', 'files-extra', 'forms', 'vault']
      : ['skills', 'settings', 'editors', 'files', 'forms', 'vault'];
    for (const suite of suites) {
      jobs.push({ platform, runner, target: 'browser', suite, name: 'console ' + suite });
    }
  }
  return jobs;
}

export function imageMatrices(refType, event) {
  const checks = imageJobs(event === 'pull_request');
  const builds = refType === 'tag'
    ? checks.filter(job => job.suite === 'smoke').map(job => ({ ...job, suite: 'publish', name: 'Build ' + job.target }))
    : checks;
  return { matrix: { include: builds }, checks: { include: checks } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [key, matrix] of Object.entries(imageMatrices(process.env.GITHUB_REF_TYPE, process.env.GITHUB_EVENT_NAME))) {
    console.log(key + '=' + JSON.stringify(matrix));
  }
}
