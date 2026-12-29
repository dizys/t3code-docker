import { pathToFileURL } from 'node:url';

export function imageJobs() {
  const jobs = [];
  for (const [platform, runner] of [['amd64', 'ubuntu-latest'], ['arm64', 'ubuntu-24.04-arm']]) {
    for (const target of ['core', 'browser']) {
      jobs.push({ platform, runner, target, suite: 'smoke', name: target });
      if (platform === 'amd64') {
        jobs.push({ platform, runner, target, suite: 'lifecycle', name: target + ' lifecycle' });
      }
    }
    for (const suite of ['skills', 'settings', 'editors', 'files', 'forms', 'vault']) {
      jobs.push({ platform, runner, target: 'browser', suite, name: 'console ' + suite });
    }
  }
  return jobs;
}

export function imageMatrices(refType) {
  const checks = imageJobs();
  const builds = refType === 'tag'
    ? checks.filter(job => job.suite === 'smoke').map(job => ({ ...job, suite: 'publish', name: 'Build ' + job.target }))
    : checks;
  return { matrix: { include: builds }, checks: { include: checks } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [key, matrix] of Object.entries(imageMatrices(process.env.GITHUB_REF_TYPE))) {
    console.log(key + '=' + JSON.stringify(matrix));
  }
}
