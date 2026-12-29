"""Trusted scheduler's environment receipt producer (never run as an agent tool).

Run with python -I in the target environment. The scheduler must own the script,
interpreter, installed packages, Git executable, monitor config, and receipt
parent directory; agents must not have write access to them. Do not source a
candidate checkout or use a candidate-controlled environment. Use one latest
receipt file per project: publication is atomic, not an append-only history.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
from importlib import metadata
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import uuid


def utcnow():
    return datetime.now(timezone.utc).isoformat()


def checkout_identity(checkout):
    # Ignore inherited Git repository/config overrides. No hooks, network calls,
    # checkout operations, shell, or execution of project-supplied commands.
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith('GIT_')}
    def git(*args):
        return subprocess.run(['git', '-C', str(checkout), *args], check=True,
                              capture_output=True, text=True, timeout=10, env=env).stdout.strip()
    if Path(git('rev-parse', '--show-toplevel')).resolve() != checkout:
        raise ValueError('checkout must be the worktree root')
    branch = git('symbolic-ref', '--quiet', '--short', 'HEAD')
    sha = git('rev-parse', '--verify', 'HEAD^{commit}')
    if not re.fullmatch('[0-9a-f]{40}', sha):
        raise ValueError('checkout does not have a full SHA-1 commit identity')
    return branch, sha


def observations(backend, packages):
    facts = {'packages': {}}
    for name in packages:
        try:
            installed = metadata.version(name)
        except metadata.PackageNotFoundError:
            continue  # A missing version is not an observed match.
        if installed:
            facts['packages'][name] = installed
    if backend != 'cuda':
        return facts  # Unknown is not false, nor a successful CUDA-compatible backend.
    try:
        import torch
        if not torch.version.cuda or getattr(torch.version, 'hip', None):
            facts['device_available'] = False
            return facts
        facts['device_available'] = bool(torch.cuda.is_available() and torch.cuda.device_count() > 0)
        if facts['device_available']:
            index = torch.cuda.current_device()
            facts['device_model'] = torch.cuda.get_device_name(index)
            device = torch.device('cuda', index)
            tensor = torch.tensor([17, 25], dtype=torch.int32, device=device)
            facts['device_type'] = tensor.device.type
            facts['tensor_roundtrip'] = tensor.device == device and (tensor + 1).cpu().tolist() == [18, 26]
    except (ImportError, RuntimeError, OSError, AssertionError, AttributeError):
        # Capability not measured: leave absent unless a tensor operation failed
        # on a positively identified device. Never disclose raw runtime errors.
        if facts.get('device_available'):
            facts['tensor_roundtrip'] = False
    return facts


def publish(path, record):
    # Same-directory temp + replace: readers see a complete old or new record.
    # Overlap intentionally invalidates the older reference rather than merging
    # or accepting stale evidence. Only one bounded record is retained.
    tmp = tempfile.NamedTemporaryFile(dir=path.parent, prefix='.checkpoint-', delete=False)
    try:
        with tmp:
            tmp.write(json.dumps(record, ensure_ascii=True, allow_nan=False).encode('ascii') + b'\n')
            tmp.flush()
            os.fsync(tmp.fileno())
        # Windows readers and overlapping atomic replacements can briefly
        # deny delete sharing. Never fall back to truncating the live file.
        for retry in range(7):
            try:
                os.replace(tmp.name, path)
                break
            except PermissionError as exc:
                if getattr(exc, 'winerror', None) not in (5, 32) or retry == 6:
                    raise
                time.sleep(.01 * 2**retry)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def run(args):
    checkout = args.checkout.resolve(strict=True)
    monitor = args.monitor.resolve(strict=True)
    if monitor.is_relative_to(checkout):
        raise ValueError('monitor must be outside the checkout')
    config = json.loads(monitor.read_text(encoding='utf-8'))
    path = Path(config['checkpoint_environment_file'])
    if (not path.is_absolute() or path.is_symlink() or path.resolve().is_relative_to(checkout)
            or path.resolve() == monitor or not path.parent.is_dir()):
        raise ValueError('unsafe receipt location')
    environments = config.get('checkpoint_environment')
    declared = isinstance(environments, dict) and args.backend in environments
    policy = environments[args.backend] if declared else None
    if declared:
        required = policy.get('packages') if isinstance(policy, dict) else None
        if (not isinstance(required, dict) or not 2 <= len(required) <= 128 or args.project_id not in required
                or not all(isinstance(name, str) and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}', name)
                           and isinstance(version, str) and version for name, version in required.items())
                or not all(isinstance(policy.get(k), str) and policy.get(k) for k in ('device_model', 'device_type'))):
            raise ValueError('incomplete environment policy')
    else:
        # With no per-backend policy, only the engine version implied by the
        # scheduled release target is expected; device facts are measured.
        if not isinstance(args.target_ref, str) or not re.fullmatch(r'v?\d+(?:\.\d+)+(?:[a-z0-9.+-]*)', args.target_ref):
            raise ValueError('incomplete environment policy')
        required = {args.project_id: args.target_ref.removeprefix('v')}
    if (not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}', args.run_id)
            or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._/+:-]{0,127}', args.target_ref)
            or args.step < 1 or args.attempt < 1):
        raise ValueError('invalid scheduler task context')
    if (re.fullmatch(r'v?\d+(?:\.\d+)+(?:[a-z0-9.+-]*)', args.target_ref)
            and required[args.project_id].split('+')[0] != args.target_ref.removeprefix('v').split('+')[0]):
        raise ValueError('policy engine version disagrees with the scheduled target')
    started = utcnow()
    branch, sha = checkout_identity(checkout)
    facts = observations(args.backend, required)
    if checkout_identity(checkout) != (branch, sha):
        raise ValueError('checkout changed during measurement')
    probe_id = uuid.uuid4().hex
    record = dict(schema_version=1, probe_id=probe_id, project_id=args.project_id,
                  backend=args.backend, run_id=args.run_id, step=args.step, attempt=args.attempt,
                  target_ref=args.target_ref, branch=branch, commit=sha, started_at=started,
                  finished_at=utcnow(), **facts)
    publish(path, record)
    print('env', probe_id, sha)
    # Evidence may also identify a failed or incomplete probe. No success bit
    # from this process is consumed by the verifier; it checks the facts itself.
    device_ok = (not declared) or (facts.get('device_type') == policy['device_type']
                                   and facts.get('device_model') == policy['device_model'])
    return 0 if (facts.get('device_available') is True and facts.get('tensor_roundtrip') is True
                 and device_ok and facts['packages'] == required) else 1


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--monitor', type=Path, required=True)
    parser.add_argument('--checkout', type=Path, required=True)
    parser.add_argument('--project-id', choices=('vllm', 'sglang'), required=True)
    for key in ('backend', 'run-id', 'target-ref'):
        parser.add_argument('--' + key, required=True)
    for key in ('step', 'attempt'):
        parser.add_argument('--' + key, type=int, required=True)
    args = parser.parse_args(argv)
    if not sys.flags.isolated:
        parser.error('launch with python -I using the trusted runner interpreter')
    try:
        return run(args)
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError):
        print('Probe could not publish trustworthy evidence; check scheduler configuration and checkout.', file=sys.stderr)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
