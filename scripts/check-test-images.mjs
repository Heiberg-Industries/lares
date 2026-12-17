// Tests must not depend on Docker Hub being reachable. CI points testcontainers at our own copy of
// the two test database images (TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX in tests.yml), and
// scripts/test-images.json pins what those copies are, by digest.
//
// This check fails when:
//  - a test names a Docker Hub image that scripts/test-images.json does not list (a new image would
//    be pulled from Docker Hub, since the mirror would not have it);
//  - a test runs a listed image straight through the docker command (testcontainers' prefix does not
//    reach that, so it would pull from Docker Hub);
//  - tests.yml stops pointing testcontainers at the mirror registry;
//  - the pgvector pin differs from the one the box itself runs (services/box/third-party-images.json).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const pins = JSON.parse(readFileSync('scripts/test-images.json', 'utf8'));
const listed = new Set(Object.keys(pins.images));
const problems = [];

for (const [image, digest] of Object.entries(pins.images)) {
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) problems.push(`${image}: pin is not a sha256 digest`);
}

const tests = readFileSync('.github/workflows/tests.yml', 'utf8');
if (!tests.includes(`TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX: ${pins.registry}`)) {
  problems.push(`.github/workflows/tests.yml must set TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX: ${pins.registry}`);
}

const box = JSON.parse(readFileSync('services/box/third-party-images.json', 'utf8'));
const boxDigest = String(box.db ?? '').split('@')[1];
if (boxDigest !== pins.images['pgvector/pgvector:pg16']) {
  problems.push('pgvector pin in scripts/test-images.json differs from services/box/third-party-images.json');
}

const files = execFileSync('git', ['ls-files', '*.ts', '*.mts'], { encoding: 'utf8' }).split('\n').filter(Boolean);
const call = /(?:PostgreSqlContainer|GenericContainer)\(\s*(['"`])([^'"`]+)\1/g;
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    if (/\bdocker\b/.test(line) && /['"`]run['"`]|docker run|docker pull/.test(line) && [...listed].some((image) => line.includes(image))) {
      problems.push(`${file}: runs a listed Docker Hub image through the docker command; use the running container's image id instead`);
    }
  }
  for (const m of text.matchAll(call)) {
    const image = m[2];
    const firstPart = image.split('/')[0];
    const hasRegistry = image.includes('/') && (firstPart.includes('.') || firstPart.includes(':'));
    if (hasRegistry) continue; // not Docker Hub
    if (!listed.has(image)) problems.push(`${file}: "${image}" is a Docker Hub image not listed in scripts/test-images.json`);
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('test images: ok');
