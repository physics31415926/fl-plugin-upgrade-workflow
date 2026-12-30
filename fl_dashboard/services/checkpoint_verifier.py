"""Read-only checkpoint rules. Agent text selects records; it never supplies facts.

Objective checks consult the configured runner, local Git and repository-scoped
GitHub transport. Only a newly submitted analytical checkpoint may request an
independent AI review. Never execute a test or open an agent-reported path.
"""
from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime
from pathlib import Path

from fl_dashboard.paths import APP_ROOT

SHA = r"[a-f0-9]{40}"
RUN = r"[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}"


class Missing(Exception):
    """Only constant, non-sensitive explanations may be used here."""


class MissingConfig(Missing):
    """The project has not configured a source needed to verify this checkpoint."""


def need(condition, reason):
    if not condition:
        raise Missing(reason)


def need_config(condition, reason):
    if not condition:
        raise MissingConfig(reason)


def result(status, reason, *, config_missing=False):
    value = {"status": status, "reason": reason}
    if config_missing:
        value["config_missing"] = True
    return value


def moment(value):
    try:
        stamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
        if stamp.utcoffset() is not None:
            return stamp
    except (AttributeError, TypeError, ValueError):
        pass
    raise Missing('缺少可比较的服务端尝试时间戳。')


def window(report, start, finish):
    # Clocks have only second precision. Do not let results straddling a
    # retry boundary count for either attempt by rounding in our favour.
    need(moment(report['attempt_started_at']) < moment(start) <= moment(finish) <= moment(report['at']),
         '执行时间未完整落在本次步骤尝试与上报之间。')


def base_sha(monitor, row):
    short = row['plugin_base_sha']
    need(isinstance(short, str) and re.fullmatch(r'[0-9a-fA-F]{7,40}', short), '任务没有可唯一解析的基线提交。')
    # Only accept actual object abbreviations, not branch/tag names or a
    # prefix shared with another local object. Full pins need no expansion.
    short = short.lower()
    if len(short) == 40:
        return short
    values = monitor._git('rev-parse', '--disambiguate=' + short).stdout.splitlines()
    need(len(values) == 1 and re.fullmatch(SHA, values[0]) and values[0].startswith(short)
         and monitor._git('cat-file', '-t', values[0]).stdout.strip() == 'commit', '任务基线短 SHA 不能在项目仓库中唯一解析为提交。')
    return values[0]


def runner_context(project, row):
    from fl_dashboard.services.flflow import canonical_config_sha256, read_json

    engine = project.workflow
    need_config(engine and project.engine_name == 'vllm', '项目未配置支持此引擎的本机严格执行器。')
    cfg, monitor = engine.cfg, project.monitor
    need_config(monitor and Path(cfg['repo']).resolve() == monitor.repo, '执行器仓库与项目分支监控未绑定。')
    need(canonical_config_sha256(read_json(engine.config_path)) == engine.config_sha256,
         '执行器配置已更改，不能使用先前的验收范围。')
    monitor._validate_branch(row['branch'])
    _, head = monitor._head(row['branch'])
    need(head == base_sha(monitor, row) == cfg['plugin_base_sha'] and re.fullmatch(SHA, head),
         '监控分支基线与任务或执行器预期提交不一致。')
    need_config(row['target_vllm_ref'] and cfg['target_vllm_ref'] == row['target_vllm_ref'],
                '任务目标上游版本与执行器锁定的版本不一致。')
    platforms = [p for p in cfg['platforms'] if p['name'] == row['backend']]
    need_config(len(platforms) == 1, '执行器未为此后端定义唯一的验收范围。')
    return engine, platforms[0]


def baseline(project, row, report):
    engine, _ = runner_context(project, row)
    need(report['evidence'] == 'git ' + engine.cfg['plugin_base_sha'], '请提供 git 加完整基线提交 SHA 以核验版本基线。')
    # Same invariants as Engine._preflight; use read-only Git, do not start
    # the engine. Only explicit mismatches are failures, not unavailable refs.
    from fl_dashboard.services.flflow import git
    cfg = engine.cfg
    target = git(cfg['upstream_repo'], 'rev-parse', '--verify', '--end-of-options',
                 cfg['target_vllm_ref'] + '^{commit}').stdout.strip()
    current = project.monitor._git('rev-parse', '--verify', 'HEAD').stdout.strip()
    if target != cfg['target_vllm_commit'] or current != cfg['plugin_base_sha']:
        return result('failed', '项目基线检查失败：插件工作树提交或上游目标实际提交与锁定值不符。')
    if project.monitor._git('--no-optional-locks', 'status', '--porcelain').stdout.strip():
        return result('failed', '项目基线检查失败：插件基线工作树包含未提交改动。')
    return result('verified', '项目版本基线检查通过：目标分支、插件提交、干净工作树及上游版本对应的提交均已核对。')


def cases_for(engine, command, scope):
    # Arbitrary custom adapters do not have independently known case semantics.
    argv = command['argv']
    need_config(len(argv) > 2 and argv[1] == '{tool_dir}/scripts/strict_test.py', '该测试命令没有使用工作台已知的严格验收适配器。')
    if scope in ('unit', 'functional', 'benchmark'):
        return [(scope, '', '')]
    need_config(scope == 'e2e' and argv.count('--cases-json') == 1, '执行器未定义可独立核验的必需用例清单。')
    path = Path(argv[argv.index('--cases-json') + 1].replace('{tool_dir}', str(APP_ROOT))).resolve()
    need_config(path in engine.protected_tool_hashes, '必需用例清单不在执行器保护范围内。')
    data = path.read_bytes()
    need(hashlib.sha256(data).hexdigest() == engine.protected_tool_hashes[path], '必需用例清单与执行器锁定内容不一致。')
    rows = json.loads(data)
    expected = [(item['task'], item['model'], item['case']) for item in rows]
    need_config(expected and all(all(isinstance(s, str) and s for s in item) for item in expected)
                and len(set(expected)) == len(expected), '必需用例清单为空、有重复项或结构不完整。')
    return expected


def junit_check(engine, backend, evidence, case, index):
    from scripts.strict_test import _slug, count_junit, runner_invocation_count

    # Resolve only the runner's own artifact layout, never a client-provided
    # path. A fresh work_dir may no longer have the old JUnit files: yellow.
    artifacts = Path(evidence['artifacts_dir']).resolve()
    need(artifacts.is_relative_to(engine.work_dir.resolve()) and artifacts != engine.work_dir.resolve(),
         '严格执行器原始测试产物不在受信运行目录内。')
    label = '-'.join(filter(None, (case['task'], case['model'], case['case'])))
    directory = artifacts / f'{index:03d}-{_slug(label)}'
    files = []
    for key, name, limit in [('junit','pytest-junit.xml',16 << 20), ('runner_report', f'test-results-{backend}.xml',4 << 20),
                             ('log','console.log',32 << 20)]:
        path = directory / name
        need(path == path.resolve() == Path(case.get(key, '')).resolve() and path.is_file() and path.stat().st_size <= limit,
             '本次严格测试缺少可独立读取的原始 JUnit 或执行记录。')
        files.append(path)
    junit, summary, log = files
    try:
        runner_invocation_count(log, summary)
        counts = count_junit(junit)
    except (OSError, ValueError, SyntaxError):
        raise Missing('原始 JUnit 或运行器日志不能证明单次 pytest 子进程完整执行。') from None
    need(all(case.get(key) == value for key, value in counts.items()), '原始 JUnit 中的实际执行结果与测试回执不一致。')


def runner(project, row, report):
    match = re.fullmatch(rf'flflow ({RUN}) ({SHA})', report['evidence'])
    need(match, '需要 flflow 执行编号和完整候选提交 SHA，文本或退出码不能证明测试已执行。')
    run_id, sha = match.groups()
    engine, platform = runner_context(project, row)
    state = engine.status()
    need(state.get('run_id') == run_id and state.get('dry_run') is False, '未找到对应的非模拟执行记录，或执行器已有更新运行。')
    need(state.get('config_sha256') == engine.config_sha256 == state.get('latest_config_sha256')
         and all(state.get(k) == engine.cfg[k] for k in ('plugin_base_sha', 'target_vllm_ref', 'target_vllm_commit')),
         '执行器记录与当前项目配置、基线或上游目标不一致。')
    backend = row['backend']
    attempts = state['platforms'].get(backend, {}).get('attempts') or []
    need(attempts, '执行器没有此后端的尝试记录。')
    attempt = attempts[-1]
    n = report['attempt']
    need(attempt.get('number') == n and attempt.get('config_sha256') == engine.config_sha256
         and attempt.get('plugin_commit') == sha, '执行器最新尝试与本次编号、配置或候选提交不符。')
    window(report, attempt['started_at'], attempt.get('finished_at'))
    monitor = project.monitor
    ref = f'refs/flflow/{run_id}/{backend}/attempt-{n}'
    need(monitor._git('rev-parse', '--verify', ref).stdout.strip() == sha and monitor._ancestor(engine.cfg['plugin_base_sha'], sha),
         '候选提交未绑定到本次执行器引用和目标分支基线。')
    commands = platform['test_commands']
    tests = attempt.get('tests', {})
    for command in commands:
        scope = command['scope']
        receipts = [r for r in attempt.get('commands', []) if r.get('label') == 'test-' + scope]
        need(len(receipts) == 1, '存在未执行或不能唯一定位的必需测试命令。')
        receipt = receipts[0]
        window(report, receipt['started_at'], receipt.get('finished_at'))
        if receipt.get('status') == 'failed' and tests.get(scope, {}).get('status') == 'failed':
            return result('failed', '本次候选提交在指定后端的必需测试命令执行失败。')
        need(receipt.get('status') == 'passed' and type(receipt.get('exit_code')) is int and receipt['exit_code'] == 0
             and tests.get(scope, {}).get('status') == 'passed', '必需测试命令未全部成功结束，不能核验。')
        e = tests[scope]['evidence']
        expected_version = row['target_vllm_ref'].removeprefix('v')
        need(e.get('platform') == backend and e.get('scope') == scope and e.get('plugin_head') == sha == e.get('plugin_commit')
             and e.get('plugin_commit_verified') is True and e.get('target_vllm_commit') == engine.cfg['target_vllm_commit']
             and e.get('target_vllm_ref') == row['target_vllm_ref'] and e.get('expected_installed_version') == expected_version
             and str(e.get('installed_vllm_version')).split('+')[0] == expected_version and e.get('status') == 'passed'
             and e.get('issues') == [], '严格测试记录的环境、目标版本、后端或提交不完整。')
        expected = cases_for(engine, command, scope)
        cases = e.get('cases') or []
        need(sorted((c['task'], c['model'], c['case']) for c in cases) == sorted(expected), '本次实际执行用例与项目必需用例清单不一致。')
        for index, c in enumerate(cases, 1):
            need(all(type(c.get(k)) is int for k in ('executed', 'passed', 'collected', 'failed', 'skipped', 'errors', 'exit_code'))
                 and c['executed'] > 0 and c['collected'] == c['executed'] == c['passed'] and c['issues'] == []
                 and all(c[k] == 0 for k in ('failed', 'skipped', 'errors', 'exit_code'))
                 and c.get('pytest_invocations_verified') is True, '存在未实际执行、跳过、失败或缺少严格测试回执的必需用例。')
            junit_check(engine, backend, e, c, index)
        need(all(type(e.get(k)) is int and e[k] == sum(c[k] for c in cases) for k in ('executed', 'passed', 'failed', 'skipped')),
             '测试汇总与实际逐用例计数不一致。')
    need(commands and attempt.get('status') == 'passed' and state['platforms'][backend].get('status') == 'passed', '执行器后端尝试未完整通过。')
    final = engine.status()
    need(final.get('run_id') == run_id and final.get('platforms', {}).get(backend) == state['platforms'][backend],
         '读取执行证据期间该后端的运行或尝试已更新。')
    return result('verified', '本次候选提交、后端、执行器尝试和必需用例均已匹配，所有用例实际执行并通过，无跳过。')


def scheduler_json(monitor, name):
    path = Path(monitor.config.get(name, ''))
    need_config(path.is_absolute() and path.is_file() and not path.resolve().is_relative_to(monitor.repo.resolve()),
                '可信执行器收据文件未配置，或不在项目仓库之外。')
    with path.open('rb') as stream:
        data = stream.read(1024 * 1024 + 1)
    need(len(data) <= 1024 * 1024, '可信执行器收据文件超出可核验范围。')
    return json.loads(data)


def environment(project, row, report):
    m = project.monitor
    need_config(m is not None, '项目未配置分支监视器，无法核验环境探针。')
    configured = m.config.get('checkpoint_environment') if m else None
    policy = configured.get(row['backend']) if isinstance(configured, dict) else None
    if not isinstance(policy, dict):
        policy = {}
    declared = policy.get('packages')
    packages = (declared if isinstance(declared, dict) and project.engine_name in declared and len(declared) >= 2
                and all(isinstance(v, str) and v for v in declared.values()) else None)
    match = re.fullmatch(rf'env ([A-Za-z0-9-]{{1,80}}) ({SHA})', report['evidence'])
    need(match, '环境准备需要 env 探针编号和完整基线提交 SHA，不使用后续回归替代。')
    ref = row['target_vllm_ref']
    version_like = bool(re.fullmatch(r'v?\d+(?:\.\d+)+(?:[a-z0-9.+-]*)', ref or ''))
    expected = ref.removeprefix('v') if version_like else None
    if version_like:
        if packages is not None:
            version = packages[project.engine_name]
            need((version if '+' in expected else version.split('+')[0]) == expected, '环境规则的目标引擎版本与任务版本不一致。')
    else:
        if ref:
            # A non-release ref has no version to compare the engine against, so
            # it still needs an explicit policy binding ref to its packages.
            need_config(policy.get('target_ref') == ref, '项目没有为该非发布版本引用绑定目标引擎软件包。')
        need_config(packages is not None, '环境规则缺少目标引擎和关键依赖的确切版本。')
    m._validate_branch(row['branch'])
    need(m._head(row['branch'])[1] == base_sha(m, row) == match[2], '环境探针对应的提交不是任务的分支基线。')
    e = scheduler_json(m, 'checkpoint_environment_file')
    need(e.get('schema_version') == 1 and e.get('probe_id') == match[1] and e.get('commit') == match[2]
         and all(e.get(k) == row[k] for k in ('project_id', 'run_id', 'branch', 'backend')) and e.get('target_ref') == ref
         and all(type(e.get(k)) is int and e[k] == report[k] for k in ('step', 'attempt')), '实测环境收据未绑定此项目、步骤、尝试或目标。')
    window(report, e['started_at'], e['finished_at'])
    need(type(e.get('device_available')) is bool, '缺少设备可用性实测结果。')
    if not e['device_available']:
        return result('failed', '本次环境探针未检测到可用的目标设备。')
    need(type(e.get('tensor_roundtrip')) is bool, '缺少在目标设备上执行张量并读回的实测结果。')
    if not e['tensor_roundtrip']:
        return result('failed', '本次环境探针未能在目标设备执行张量并读回结果。')
    for k in ('device_type', 'device_model'):
        need(isinstance(e.get(k), str) and e[k], '环境探针未返回设备类型或具体型号。')
        if policy.get(k) and e[k] != policy[k]:
            return result('failed', '实际设备类型或型号与项目的环境要求不一致。')
    if packages is not None:
        for k, version in packages.items():
            actual = e.get('packages', {}).get(k)
            need(isinstance(actual, str) and actual, '环境探针未报告全部必需软件包的实测版本。')
            if actual != version:
                return result('failed', '实际引擎或关键依赖版本与项目的环境要求不一致。')
        return result('verified', '本次环境探针验证了实际可用设备、具体型号、目标引擎和关键依赖版本。')
    actual = e.get('packages', {}).get(project.engine_name)
    need(isinstance(actual, str) and actual, '环境探针未报告全部必需软件包的实测版本。')
    if (actual if '+' in expected else actual.split('+')[0]) != expected:
        return result('failed', '实际引擎版本与任务目标版本不一致。')
    return result('verified', '本次环境探针验证了实际可用设备、具体型号和目标引擎版本。')


def bound(project, row, report):
    # An agent-provided run number plus a time window cannot distinguish two
    # concurrent Harness tasks at the same SHA. The association must come
    # from a separate trusted scheduler/operator, never from the reporting API.
    monitor = project.monitor
    key = f"{report['step']}:{report['attempt']}"
    need_config(monitor, '项目未配置分支监控与可信执行器关联来源。')
    bindings = monitor.config.get('checkpoint_bindings', {})
    if 'checkpoint_bindings_file' in monitor.config:
        # Provisioned once outside the repository; only the trusted scheduler
        # should have write access. Ignore inline entries in file mode.
        bindings = scheduler_json(monitor, 'checkpoint_bindings_file')
    need(bindings.get(row['run_id'], {}).get(key) == report['evidence'],
         '缺少服务端针对本任务、步骤和尝试的执行编号及提交绑定，不能仅凭时间或报告认领其他运行。')


def ci(project, row, report):
    match = re.fullmatch(rf'ci ([1-9][0-9]{{0,18}}) ({SHA})', report['evidence'])
    need(match, '需要 ci 加 GitHub Actions 运行编号与完整提交 SHA。')
    rid, sha = int(match[1]), match[2]
    bound(project, row, report)
    m, backend, branch = project.monitor, row['backend'], row['branch']
    m._validate_branch(branch)
    need_config(m.github_repo, '未配置项目的 GitHub 仓库。')
    policy = m.config.get('checkpoint_ci', {}).get(backend, {})
    wid, names = policy.get('workflow_id'), policy.get('required_jobs')
    need_config(type(wid) is int and wid > 0 and isinstance(names, list) and names
                and all(isinstance(s, str) and s.strip() for s in names) and len(names) == len(set(names))
                and all(m._ci_job_kind(backend, {'name': s}) in ('setup', 'test') for s in names)
                and any(m._ci_job_kind(backend, {'name': s}) == 'test' for s in names),
                '项目没有为此后端定义完整的必需 CI 作业清单及工作流编号。')
    pr_number = m.pins(branch).get(backend) or m.backend_prs.get(backend)
    if isinstance(pr_number, dict):
        pr_number = pr_number.get('number')
    need_config(type(pr_number) is int and pr_number > 0, '目标分支和后端未绑定唯一的 PR。')
    pr = m._api(f'pulls/{pr_number}', True)
    base = base_sha(m, row)
    need(pr.get('number') == pr_number and pr.get('state') == 'open' and pr.get('base', {}).get('ref') == branch
         and pr.get('head', {}).get('sha') == sha and pr.get('base', {}).get('sha') == base,
         '当前后端 PR 的状态、基线或源提交与任务不一致。')
    # A PR can replace its own job definitions. Do not accept a changed CI
    # definition just because the job names and workflow id remained stable.
    base_ci = m._git('rev-parse', '--verify', base + ':.github').stdout.strip()
    need(re.fullmatch(SHA, base_ci) and m._git('rev-parse', '--verify', sha + ':.github').stdout.strip() == base_ci,
         '无法证明候选提交沿用了可信基线的 CI 定义。')
    # Do not accept an older run on the same immutable head. Check the whole
    # bounded response; hitting the cap is indeterminate rather than green.
    runs = m._api(f'actions/workflows/{wid}/runs?head_sha={sha}&event=pull_request&per_page=100', True)
    rows = runs['workflow_runs']
    need(len(rows) == runs.get('total_count') and 0 < len(rows) <= 100, '提交对应的 CI 运行列表不完整。')
    matching = [r for r in rows if m._pr_ci_run_matches(r, pr, sha) and r.get('workflow_id') == wid]
    need(matching and max(matching, key=lambda r: (moment(r['run_started_at']), r['id']))['id'] == rid,
         '报告未指向当前 PR 和提交的最新必需 CI 运行。')
    run = next(r for r in matching if r['id'] == rid)
    ra = run.get('run_attempt')
    need(type(ra) is int and ra > 0 and run.get('status') == 'completed', '必需 CI 运行尚未完整结束。')
    window(report, run['run_started_at'], run['updated_at'])
    jobs = m._api(f'actions/runs/{rid}/attempts/{ra}/jobs?per_page=100', True)
    rows = jobs['jobs']
    need(len(rows) == jobs.get('total_count') and 0 < len(rows) <= 100, '此 CI 尝试的作业列表不完整。')
    outcomes = []
    for name in names:
        subset = [j for j in rows if j.get('name') == name]
        need(len(subset) == 1, '缺少必需 CI 作业或同名作业不能唯一定位。')
        job = subset[0]
        need(job.get('run_id') == rid and job.get('run_attempt') == ra and job.get('head_sha') == sha
             and job.get('status') == 'completed', '必需 CI 作业与本次提交或运行尝试不一致。')
        window(report, job['started_at'], job['completed_at'])
        outcomes.append(job.get('conclusion'))
    if any(c in ('failure', 'timed_out', 'startup_failure') for c in outcomes):
        return result('failed', '匹配当前 PR、提交及后端的必需 CI 作业失败。')
    need(all(c == 'success' for c in outcomes), '此后端的必需 CI 作业未全部成功。')
    return result('verified', '已从 GitHub 核对当前 PR、最新 CI 尝试、提交与后端，必需作业全部通过。')


def evaluate_checkpoint(project, row, report, *, allow_ai=False):
    """Evaluate a server-created report. Fail closed and never expose provider errors."""
    try:
        from fl_dashboard.services.workflow_runs import PLANS

        need(row.get('project_id') == project.id and row.get('executor') in ('harness', 'flagscale'),
             '此报告不属于该项目的 Harness 工作流。')
        plan, step = PLANS[row['kind']], report['step']
        need(row['steps'] == plan and type(step) is int and 1 <= step <= len(plan)
             and report['label'] == plan[step - 1], '步骤编号或标签与项目流程定义不一致。')
        need(report.get('source') == 'agent' and report.get('status') == 'reported'
             and type(report.get('attempt')) is int and report['attempt'] > 0, '未找到有效的本次步骤报告。')
        label = report['label']
        if row['kind'] == 'version_upgrade' and step >= 6:
            need(row.get('approval'), '新增模型测试与最终核查仍需单独的人工授权。')
        if label == '版本基线':
            return baseline(project, row, report)
        if label == '环境准备':
            return environment(project, row, report)
        if row['kind'] == 'precision_check':
            if step == len(plan):
                raise Missing('请人工复核基线与输入身份、预设阈值、四项独立结论及证据时效。普通回归不能替代精度对齐。')
            return dict(result('reported', '已记录本步证据，可继续下一步。精度结论在最终报告中统一复核。'),
                        record_only=True)
        if label in ('回归验收', '定向验收'):
            bound(project, row, report)
            return runner(project, row, report)
        if label == 'PR 与 CI 核查':
            return ci(project, row, report)
        if label in ('差异分析', '兼容适配', '复现定位', '后端适配'):
            need(allow_ai, '只读预览不调用 AI。请查看此尝试上报时保存的审核记录。')
            from fl_dashboard.services.ai_checkpoint_review import evaluate_ai_checkpoint

            decision = evaluate_ai_checkpoint(project, row, report)
            need(decision.get('status') == 'reported' or decision.get('review_method') == 'ai',
                 '未收到可识别的独立 AI 审核结论，请补充证据或人工复核。')
            return decision
        reasons = {'范围确认': '请由操作员确认目标后端范围及验收项清单后核验。',
                   '新版本支持模型测试': '缺少与已授权新增模型清单逐项绑定的本次执行结果，普通回归不能替代。'}
        if label in reasons:
            raise Missing(reasons[label])
        raise MissingConfig('此步骤尚无项目定义的自动核验规则。')
    except MissingConfig as exc:
        return result('reported', str(exc), config_missing=True)
    except Missing as exc:
        return result('reported', str(exc))
    except Exception:
        return result('reported', '项目的可信来源不可用，或执行回执字段不完整。')
