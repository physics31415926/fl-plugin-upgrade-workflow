"""Exercise the generated Node adapter, including a second sync checkpoint."""

import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from fl_dashboard.monitoring.sync_projection import generate_projection


@unittest.skipUnless(shutil.which('node'), 'requires Node.js')
class ProjectionTests(unittest.TestCase):
    def test_full_snapshots_strip_only_this_pair(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            owned = {'state': '.github/pair.json', 'workflow': '.github/workflows/pair.yml'}
            (root / 'pair.cjs').write_text(generate_projection(owned), encoding='utf-8')
            (root / 'forward-sync-projection.cjs').write_text('''
const assert = require('node:assert/strict');
module.exports = async ({github, scope, sourceSha, sourceCheckpoint, projectionCheckpoint}) => {
  const api = github.rest.git;
  const tree = async sha => (await api.getCommit({...scope,commit_sha:sha})).data.tree.sha;
  assert.equal(await tree(sourceCheckpoint), await tree(projectionCheckpoint));
  return {projectionSha:(await api.createCommit({...scope, tree:await tree(sourceSha)})).data.tree};
};''', encoding='utf-8')
            (root / 'check.cjs').write_text('''
const assert=require('node:assert/strict'), run=require('./pair.cjs');
const files = {
  cut: {'app.py':'0', '.github/workflows/build.yml':'0'},
  setup: {'app.py':'0', '.github/workflows/build.yml':'0', '.github/pair.json':'1', '.github/workflows/pair.yml':'1'},
  later: {'app.py':'2', '.github/workflows/build.yml':'2', '.github/pair.json':'1', '.github/workflows/pair.yml':'3'},
};
const git = {
  async getCommit({commit_sha:s}) { return {data:{tree:{sha:s}}}; },
  async getTree({tree_sha}) {
    const [root, prefix='']=tree_sha.split(':'); const items=new Map();
    for (const f of Object.keys(files[root])) {
      if (!f.startsWith(prefix)) continue;
      const [path,...rest]=f.slice(prefix.length).split('/');
      items.set(path,{path,sha:rest.length?root+':'+prefix+path+'/':files[root][f],type:rest.length?'tree':'blob',mode:rest.length?'040000':'100644'});
    }
    return {data:{tree:[...items.values()]}};
  },
  async createTree({base_tree,tree}) {
    const result={...files[base_tree]};
    for (const e of tree) {assert.equal(e.sha,null); assert.ok(Object.hasOwn(result,e.path)); delete result[e.path];}
    const match=Object.keys(files).find(k=>JSON.stringify(files[k])===JSON.stringify(result));
    files[match||'clean']=result; return {data:{sha:match||'clean'}};
  },
  async createCommit({tree}) { return {data:{tree}}; },
};
(async()=>{
 const args={github:{rest:{git}},scope:{owner:'org',repo:'project'}};
 assert.deepEqual(await run({...args,sourceCheckpoint:'cut',projectionCheckpoint:'cut',sourceSha:'setup'}),{projectionSha:'cut',noContentChange:true});
 const out=await run({...args,sourceCheckpoint:'setup',projectionCheckpoint:'cut',sourceSha:'later'});
 assert.equal(out.noContentChange,false); assert.deepEqual(files[out.projectionSha],{'app.py':'2','.github/workflows/build.yml':'2'});
 git.getTree=async()=>({data:{truncated:true,tree:[]}});
 await assert.rejects(run({...args,sourceCheckpoint:'cut',projectionCheckpoint:'cut',sourceSha:'later'}),/Incomplete/);
})().catch(e=>{console.error(e);process.exitCode=1});''', encoding='utf-8')
            subprocess.run([shutil.which('node'), 'check.cjs'], cwd=root, check=True, timeout=15)
