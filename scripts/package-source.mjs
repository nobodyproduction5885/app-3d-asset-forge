import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import JSZip from 'jszip';
import { isExcluded, listTree, readBlob, repositoryRoot, resolveCommitAndTree, unexpectedUntracked } from './git-source.mjs';

const root = repositoryRoot(process.cwd());
const untracked = unexpectedUntracked(root);
if (untracked.length) console.warn('Unexpected untracked non-generated files (not packaged):\n' + untracked.join('\n'));
const { treeSha } = resolveCommitAndTree(root, 'HEAD');
const packageJson = JSON.parse(readBlob(root, treeSha + ':package.json').toString('utf8'));
const projectName = String(packageJson.name ?? 'app-3d-asset-forge');
const version = String(packageJson.version ?? '0.0.0');
const outputDir = path.join(root, 'artifacts');
const outputPath = path.join(outputDir, projectName + '-source-v' + version + '.zip');
const zip = new JSZip();
const fixedDate = new Date('1980-01-01T00:00:00.000Z');
for (const entry of listTree(root, treeSha).filter((candidate) => !isExcluded(candidate.path, false))) {
  zip.file(projectName + '/' + entry.path, readBlob(root, entry.objectId), { date: fixedDate, createFolders: false });
}
await mkdir(outputDir, { recursive: true });
const archive = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 7 }, platform: 'UNIX' });
await JSZip.loadAsync(archive, { checkCRC32: true });
await writeFile(outputPath, archive);
const sha256 = createHash('sha256').update(archive).digest('hex');
await writeFile(outputPath + '.sha256', sha256 + '  ' + path.basename(outputPath) + '\n');
console.log('Created ' + outputPath + ' from exact Git tree ' + treeSha);
console.log('SHA-256 ' + sha256);
