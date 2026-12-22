import { symlink } from 'node:fs/promises';
import path from 'node:path';

// Makes `file` (absolute) reachable through a link inside `dir` and returns its
// path relative to `dir`. A file symlink on Windows needs Developer Mode or
// admin rights, a junction to the file's folder needs neither.
export async function linkOutsideFile(file, dir, name) {
  if (process.platform === 'win32') {
    await symlink(path.dirname(file), path.join(dir, name), 'junction');
    return `${name}/${path.basename(file)}`;
  }
  const link = `${name}${path.extname(file)}`;
  await symlink(file, path.join(dir, link));
  return link;
}
