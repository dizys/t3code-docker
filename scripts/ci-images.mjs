import { pathToFileURL } from 'node:url';

export function imageJobs(event) {
  const jobs = [];
  for (const [platform, runner] of [['amd64', 'ubuntu-latest'], ['arm64', 'ubuntu-24.04-arm']]) {
    for (const target of ['core', 'browser']) {
      jobs.push({ platform, runner, target, suite: 'smoke', name: target });
      if (event === 'pull_request' && platform === 'amd64') {
        jobs.push({ platform, runner, target, suite: 'lifecycle', name: target + ' lifecycle' });
      }
    }
    if (event === 'pull_request') {
      for (const suite of ['skills', 'settings', 'editors', 'files', 'forms', 'vault']) {
        jobs.push({ platform, runner, target: 'browser', suite, name: 'console ' + suite });
      }
    }
  }
  return jobs;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify({ include: imageJobs(process.env.GITHUB_EVENT_NAME) }));
}
