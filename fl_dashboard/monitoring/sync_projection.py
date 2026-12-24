"""Generate a pair-local adapter for the repository's native commit projector."""

import json


def generate_projection(files: dict[str, str]) -> str:
    # Exclude only this setup PR's files, not all workflows or all of .github.
    # The upstream projector uses full trees (including its checkpoint equality
    # check), so skipping the setup commit or filtering just the tip is not enough.
    paths = sorted(set(files.values()))
    return _ADAPTER.replace('/* SOURCE_ONLY */', json.dumps(paths))


_ADAPTER = '''"use strict";
const project = require("./forward-sync-projection.cjs");
const sourceOnly = /* SOURCE_ONLY */;

module.exports = async function projectWithoutSetup(args) {
  const git = args.github.rest.git;
  const listings = new Map();
  const trees = new Map();
  async function entries(sha) {
    if (!listings.has(sha)) {
      listings.set(sha, git.getTree({ ...args.scope, tree_sha: sha }).then(({ data }) => {
        if (data.truncated || !Array.isArray(data.tree)) throw new Error("Incomplete forward-sync Git tree");
        return new Map(data.tree.map(entry => [entry.path, entry]));
      }));
    }
    return listings.get(sha);
  }
  async function withoutSetup(root) {
    const changes = [];
    for (const path of sourceOnly) {
      let parent = root;
      const parts = path.split("/");
      for (let i = 0; i < parts.length; i++) {
        const entry = (await entries(parent)).get(parts[i]);
        if (!entry) break;
        if (i === parts.length - 1) {
          if (entry.type !== "blob") throw new Error("Unexpected forward-sync setup entry: " + path);
          changes.push({ path, mode: entry.mode, type: "blob", sha: null });
        } else if (entry.type === "tree") parent = entry.sha;
        else break;
      }
    }
    if (!changes.length) return root;
    return (await git.createTree({ ...args.scope, base_tree: root, tree: changes })).data.sha;
  }
  // Delegate history validation, metadata and retry behavior to the existing
  // projector. Only its view of commit trees changes, never the source refs.
  const projectedGit = {
    async getCommit(params) {
      const reply = await git.getCommit(params);
      const commit = reply.data, root = commit.tree.sha;
      if (!trees.has(root)) trees.set(root, withoutSetup(root));
      return { ...reply, data: { ...commit, tree: { ...commit.tree, sha: await trees.get(root) } } };
    },
    createCommit: params => git.createCommit(params),
  };
  const checkpoint = await projectedGit.getCommit({ ...args.scope, commit_sha: args.projectionCheckpoint });
  const tip = await projectedGit.getCommit({ ...args.scope, commit_sha: args.sourceSha });
  const projected = await project({ ...args, github: { rest: { git: projectedGit } } });
  return { ...projected, noContentChange: checkpoint.data.tree.sha === tip.data.tree.sha };
};
'''
