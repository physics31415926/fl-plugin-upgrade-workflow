"""Start the local workbench with operator checkpoint review enabled for this process only."""
import getpass
import hashlib
import os
from pathlib import Path
import subprocess
import sys


def main(argv):
    if not argv or '--help' in argv or not sys.stdin.isatty():
        print('Usage (interactive terminal): python -I scripts/configure_checkpoint_review.py --projects-config <projects.json> [existing serve options]')
        return 2 if '--help' not in argv else 0
    key = getpass.getpass('Local operator review passphrase (16-512 characters): ')
    if not 16 <= len(key) <= 512 or key != getpass.getpass('Confirm passphrase: '):
        print('Passphrases must match and contain 16-512 characters.', file=sys.stderr)
        return 2
    env = dict(os.environ, FL_CHECKPOINT_REVIEW_KEY_SHA256=hashlib.sha256(key.encode()).hexdigest())
    del key
    server = Path(__file__).resolve().with_name('flflow.py')
    return subprocess.call([sys.executable, '-B', str(server), 'serve', *argv], env=env)


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
