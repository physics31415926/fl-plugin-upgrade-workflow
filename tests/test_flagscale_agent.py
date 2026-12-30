import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from fl_dashboard.agents.agent_settings import AgentSettingsStore, FlagScaleSettingsStore, validate_flagscale_settings
from fl_dashboard.agents.codex_sessions import CodexSessionManager, SessionError
from fl_dashboard.agents.flagscale_adapter import FlagScaleClient, FlagScaleSessionManager, flagscale_availability, CAPABILITIES, KEY_ENV
from fl_dashboard.agents.flagscale_worker import outcome


DUMMY_KEY = "explicit-dummy-flagscale-key-for-tests-only"


def store_at(path):
    return FlagScaleSettingsStore(path, encrypt=lambda value: b"dummy-cipher:" + value[::-1],
                                decrypt=lambda value: value[len(b"dummy-cipher:"):][::-1])


# Native API fixture, not a fake dashboard completion signal. The actual bridge
# captures KernelResult even when the CLI's single-shot wrapper swallows errors.
NATIVE = r'''
from dataclasses import dataclass
from types import SimpleNamespace
import json, os, pathlib, time

@dataclass
class AgentConfig:
    provider: str = 'anthropic'
    model: str = 'fixture'
    api_key: str = ''
    base_url: str = ''
    max_iterations: int = 200
    max_continuations: int = 20
    max_context_tokens: int = 0
    max_output_tokens: int = 8192
    thinking_budget: int = 0
    time_budget_sec: int = 0
    session_dir: str = ''
    shell_env: dict = None

class History:
    def __init__(self):
        self._messages, self._full_log = [], []
    @property
    def messages(self):
        return self._messages
    def append(self, message):
        self._messages.append(message)
        self._full_log.append(message)
    def hard_reset(self, summary):
        self._messages=[{'role':'assistant','content':summary}]
        self._full_log=[{'role':'assistant','content':summary}]

class AgentKernel:
    def __init__(self, agent):
        self.agent = agent
        self.deps = SimpleNamespace(on_response_fn=None, on_tool_results_fn=None,
                                    call_llm_fn=lambda messages, system=None: 'fixture',
                                    execute_tools_fn=lambda calls: [{'content': 'ok'}])
    def run_turn(self):
        a = self.agent
        if a.prompt == 'slow':
            time.sleep(20)
        if a.prompt == 'steerable':
            messages = []
            for _ in range(400):
                self.deps.call_llm_fn(messages, '')
                if messages: break
                time.sleep(0.05)
            a.text = 'steered '+json.dumps([m.get('content') for m in messages], ensure_ascii=False)+' [TASK_COMPLETE]'
            a.history.append({'role':'assistant','content':a.text})
            if self.deps.on_response_fn:
                self.deps.on_response_fn({'content':a.text})
            return SimpleNamespace(stop_reason='explicit_signal', interrupted=False, iterations=3, input_tokens=10, output_tokens=20)
        if self.deps.call_llm_fn:
            self.deps.call_llm_fn([], '')
        if self.deps.execute_tools_fn:
            self.deps.execute_tools_fn([{'name': 'Shell', 'arguments': {'secret': a.config.api_key}}])
        if a.prompt == 'exception':
            raise RuntimeError(a.config.api_key)
        endings = {'need':'[NEED_USER_INPUT]', 'inverted':'[TASK_COMPLETE] quoted before [NEED_USER_INPUT]',
                   'override':'[TASK_COMPLETE]\n_override_reason: native accepted override',
                   'complete':'[TASK_COMPLETE]', 'wrong-signal':'plain output'}
        suffix = endings.get(a.prompt, '[TASK_COMPLETE]')
        a.text = 'done '+a.config.api_key+' '+suffix
        a.history.append({'role':'assistant','content':a.text})
        if a.prompt=='hard-reset':
            a.history.hard_reset('context summary '+a.config.api_key)
            a._session_input_history.append('summary '+a.config.api_key)
            a._save_conversation_full()
        if self.deps.on_response_fn:
            self.deps.on_response_fn({'content':a.text})
        if self.deps.on_tool_results_fn:
            self.deps.on_tool_results_fn([{'name':'Shell','arguments':{'secret':a.config.api_key}}],
                                        [{'content':a.config.api_key}])
        print(a.config.api_key[:15], end='', flush=True)
        print(a.config.api_key[15:], flush=True)
        reasons={'limit':'', 'context':'context_pressure', 'continuations':'max_continuations',
                 'guard':'completion_gate_livelock: '+a.config.api_key,
                 'auth-error':'llm_error: Error code: 401 - '+a.config.api_key,
                 'llm-error':'llm_error: '+a.config.api_key}
        return SimpleNamespace(stop_reason=reasons.get(a.prompt,'explicit_signal'), interrupted=a.prompt=='native-interrupted',
                               iterations=3,input_tokens=10,output_tokens=20)

class WorkerAgent:
    def __init__(self, config):
        assert 'FLFLOW_FLAGSCALE_API_KEY' not in os.environ
        assert 'ANTHROPIC_API_KEY' not in os.environ
        assert 'OPENAI_API_KEY' not in os.environ
        assert 'FLFLOW_SHARE_PASSWORD' not in os.environ
        self.config=config
        import uuid
        self._session_id=uuid.uuid4().hex[:8]
        self._session_dir=pathlib.Path(config.session_dir)/self._session_id
        self._session_dir.mkdir(parents=True)
        self.history=History()
        self._session_input_history=[]
        self._kernel=AgentKernel(self)
        self.text=''
    def _react_loop(self):
        if self.prompt=='outside-kernel-error':
            raise RuntimeError(self.config.api_key)
        self._kernel.run_turn()
    def _save_conversation(self, completed=False, session_summary=None):
        value={'messages':self.history.messages,'full':self.history._full_log,
               'inputs':self._session_input_history,'completed':completed}
        (self._session_dir/'conversation.json').write_text(json.dumps(value))
    def _get_last_assistant_text(self):
        return self.text
    def _save_conversation_full(self):
        (self._session_dir/'conversation_full.json').write_text(json.dumps({'messages':self.history._full_log,'inputs':self._session_input_history}))
    def run(self, single_shot_query=None):
        self.prompt=single_shot_query
        self.history.append({'role':'user','content':single_shot_query})
        self._session_input_history.append(single_shot_query)
        try:
            self._react_loop()
        except Exception:
            print('native caught '+self.config.api_key)
            self.history.append({'role':'assistant','content':'error '+self.config.api_key})
        finally:
            self._save_conversation()
'''


def native_fixture(root):
    package = root / "packages"
    react = package / "flagscale_agent" / "react"
    react.mkdir(parents=True)
    (react.parent / "__init__.py").write_text("")
    (react / "__init__.py").write_text("")
    (react / "fixture.py").write_text(NATIVE, encoding="utf-8")
    (react / "agent.py").write_text("from .fixture import WorkerAgent\n")
    (react / "config.py").write_text("from .fixture import AgentConfig\n")
    (react / "kernel.py").write_text("from .fixture import AgentKernel\n")
    dist = package / "flagscale_agent-0.0.1.dist-info"
    dist.mkdir()
    (dist / "METADATA").write_text("Metadata-Version: 2.1\nName: flagscale-agent\nVersion: 0.0.1\n")
    return package


class SettingsTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.store = store_at(self.root)

    def tearDown(self):
        self.temp.cleanup()

    def test_independent_encrypted_settings_and_blank_delete(self):
        claude = AgentSettingsStore(self.root, encrypt=lambda value: value[::-1], decrypt=lambda value:value[::-1])
        claude.update({"api_key":"another-dummy-claude-key"})
        public = self.store.update({"provider":"flagscale", "api_key":DUMMY_KEY, "llm_provider":"openai",
                                    "base_url":"https://api.example.test/v1", "model":"fixture/model"})
        self.assertEqual(public["provider"], "flagscale")
        self.assertEqual(public["api_protocol"], "openai")
        self.assertNotIn(DUMMY_KEY, json.dumps(public))
        self.assertNotIn(DUMMY_KEY, self.store.path.read_text())
        self.assertNotEqual(self.store.path, claude.path)
        self.store.update({"api_key":"", "max_iterations":17})
        self.assertEqual(self.store.runtime()["api_key"], DUMMY_KEY)
        self.assertEqual(claude.runtime()["api_key"], "another-dummy-claude-key")
        self.store.update({"delete_api_key":True})
        self.assertFalse(self.store.snapshot()["configured"])
        with self.assertRaises(SessionError): self.store.runtime()

    def test_unconfigured_snapshot_needs_no_secret_or_file(self):
        self.assertFalse(self.store.snapshot()["configured"])
        self.assertFalse(self.store.path.exists())
        self.assertNotIn("api_key", self.store.snapshot())

    def test_deletion_or_rotation_cannot_publish_the_old_key(self):
        for provider, factory in (("flagscale",store_at),
                                  ("claude",lambda path:AgentSettingsStore(path,encrypt=lambda value:value[::-1],decrypt=lambda value:value[::-1]))):
            with self.subTest(provider=provider):
                store=factory(self.root/provider)
                store.update({"api_key":DUMMY_KEY})
                for update in ({"delete_api_key":True,"model":DUMMY_KEY},
                               {"api_key":"another-dummy-test-key","base_url":"https://example.test/"+DUMMY_KEY}):
                    with self.assertRaises(SessionError): store.update(update)
                self.assertEqual(store.runtime()["api_key"],DUMMY_KEY)

    def test_reject_invalid_settings_credentials_and_permission_impersonation(self):
        for payload in ({"provider":"claude"}, {"permission_mode":"acceptEdits"}, {"allowed_tools":["Shell"]},
                        {"llm_provider":"codex"}, {"max_iterations":True}, {"max_continuations":-1},
                        {"max_output_tokens":0}, {"time_budget_sec":-1}, {"max_context_tokens":None},
                        {"thinking_budget":100}, {"llm_provider":"openai","thinking_budget":1024},
                        {"thinking_budget":8192}, {"api_key":"two tokens"},
                        {"base_url":"https://name:password@example.test"},
                        {"api_key":DUMMY_KEY,"model":DUMMY_KEY}):
            with self.subTest(payload=payload), self.assertRaises(SessionError):
                self.store.update(payload)
        self.assertEqual(validate_flagscale_settings({"thinking_budget":1024})["thinking_budget"],1024)

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI roundtrip")
    def test_actual_dpapi_independent_file_has_no_plaintext(self):
        store = FlagScaleSettingsStore(self.root / "protected")
        store.update({"api_key":DUMMY_KEY})
        self.assertNotIn(DUMMY_KEY, store.path.read_text())
        self.assertEqual(store.runtime()["api_key"], DUMMY_KEY)


class WorkerIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.cwd = self.root / "worktree"
        self.cwd.mkdir()
        self.package = native_fixture(self.root)
        self.events, self.commands, self.environments = [], [], []
        self.store = store_at(self.root / "settings")
        self.store.update({"api_key":DUMMY_KEY})

        def launch(command, **kwargs):
            self.commands.append(command)
            self.environments.append(kwargs["env"])
            bootstrap = "import sys,runpy;sys.path.insert(0," + repr(str(self.package)) + ");runpy.run_path(" + repr(command[-1]) + ",run_name='__main__')"
            return subprocess.Popen([sys.executable,"-B","-c",bootstrap], **kwargs)

        self.client = FlagScaleClient(sys.executable, self.cwd, self.events.append,
                                      settings=self.store.runtime(), state_dir=self.root / "state", popen=launch)
        self.thread = self.client.request("thread/start", {})["thread"]["id"]

    def tearDown(self):
        self.client.close()
        if self.client._reader: self.client._reader.join(5)
        self.temp.cleanup()

    def run_turn(self, text):
        value = self.client.request("turn/start", {"threadId":self.thread,"input":[{"type":"text","text":text}]})
        self.client._reader.join(6)
        self.assertFalse(self.client._reader.is_alive())
        return value

    def result(self):
        return next(event["params"] for event in reversed(self.events) if event["method"]=="flagscale/result")

    def test_real_worker_scrubs_native_history_output_and_key_environment(self):
        with patch.dict(os.environ, {"ANTHROPIC_API_KEY":"other-dummy-anthropic", "OPENAI_API_KEY":"other-dummy-openai",
                                     "FLFLOW_SHARE_PASSWORD":"other-dummy-dashboard", "FLAGSCALE_HOME":"foreign-root"}):
            self.run_turn("complete")
        self.assertEqual(self.events[-1]["params"]["turn"]["status"],"completed")
        self.assertEqual(self.result()["stop_reason"],"task_complete")
        self.assertEqual(self.result()["iterations"],3)
        self.assertNotIn(DUMMY_KEY," ".join(self.commands[0]))
        self.assertNotIn("complete",self.commands[0])
        self.assertNotIn("--resume",self.commands[0])
        self.assertNotIn("ANTHROPIC_API_KEY",self.environments[0])
        self.assertNotIn("OPENAI_API_KEY",self.environments[0])
        self.assertNotIn("FLFLOW_SHARE_PASSWORD",self.environments[0])
        self.assertNotIn("FLAGSCALE_HOME",self.environments[0])
        self.assertEqual(self.environments[0][KEY_ENV],DUMMY_KEY)
        self.assertNotIn(DUMMY_KEY,json.dumps(self.events))
        self.assertNotIn(DUMMY_KEY,"\n".join(self.client.stderr))
        self.assertEqual(list(self.cwd.iterdir()),[])
        for file in (self.root/"state").rglob("*.json"):
            self.assertNotIn(DUMMY_KEY,file.read_text())
        self.assertTrue(list((self.root/"state").rglob("conversation.json")))
        tools=next(event for event in self.events if event["method"]=="flagscale/tools")
        self.assertEqual(tools["params"]["names"],["Shell"])
        self.assertNotIn("arguments",json.dumps(tools))

    def test_exit_zero_swallowed_error_and_limits_never_complete(self):
        for prompt, status, reason in (("exception","failed","native_error"),
                                      ("outside-kernel-error","failed","native_error"),
                                      ("llm-error","failed","llm_error"),
                                      ("auth-error","failed","llm_auth"),
                                      ("limit","waiting_input","iteration_limit"),
                                      ("continuations","waiting_input","max_continuations"),
                                      ("context","waiting_input","context_pressure"),
                                      ("guard","waiting_input","completion_gate_livelock"),
                                      ("need","waiting_input","need_user_input"),
                                      ("inverted","waiting_input","need_user_input"),
                                      ("wrong-signal","failed","unverified_completion_signal"),
                                      ("native-interrupted","interrupted","interrupted")):
            with self.subTest(prompt=prompt):
                self.run_turn(prompt)
                self.assertEqual(self.result()["status"],status)
                self.assertEqual(self.result()["stop_reason"],reason)
                self.assertNotEqual(self.events[-1]["params"]["turn"]["status"],"completed")
                self.assertNotIn(DUMMY_KEY,json.dumps(self.events))

    def test_followup_uses_new_native_id_with_same_dashboard_context(self):
        self.run_turn("complete")
        native=self.result()["native_session_id"]
        self.client.request("thread/resume",{"threadId":self.thread})
        self.run_turn("complete")
        self.assertNotEqual(native,self.result()["native_session_id"])
        self.assertEqual(self.result()["threadId"],self.thread)
        self.assertEqual(self.client.info["follow_up_mode"],"fresh_turn_with_context")
        self.assertFalse(self.client.info["supports_resume"])
        self.assertTrue(self.client.info["supports_mid_turn_steer"])

    def test_mid_turn_steer_is_inserted_before_the_next_model_call(self):
        self.client.request("turn/start",{"threadId":self.thread,"input":[{"type":"text","text":"steerable"}]})
        turn_id=self.client._turn_id
        with self.assertRaises(SessionError):
            self.client.request("turn/steer",{"threadId":self.thread,"expectedTurnId":"wrong","input":[{"type":"text","text":"x"}]})
        with self.assertRaises(SessionError):
            self.client.request("turn/steer",{"threadId":self.thread,"expectedTurnId":turn_id,"input":[{"type":"text","text":" "}]})
        with self.assertRaises(SessionError):
            self.client.request("turn/steer",{"threadId":self.thread,"expectedTurnId":turn_id,"input":[{"type":"text","text":"leak "+DUMMY_KEY}]})
        self.client.request("turn/steer",{"threadId":self.thread,"expectedTurnId":turn_id,"input":[{"type":"text","text":"先核对 B 方案"}]})
        self.client._reader.join(20)
        self.assertFalse(self.client._reader.is_alive())
        self.assertEqual(self.result()["status"],"completed")
        text=next(e["params"]["item"]["text"] for e in reversed(self.events)
                  if e["method"]=="item/completed" and e["params"]["item"].get("type")=="agentMessage")
        self.assertIn("【用户补充】先核对 B 方案",text)
        self.assertNotIn(DUMMY_KEY,json.dumps(self.events))

    def test_native_completion_override_and_hard_reset_save_are_supported(self):
        self.run_turn("override")
        self.assertEqual(self.result()["status"],"completed")
        self.run_turn("hard-reset")
        self.assertEqual(self.result()["status"],"completed")
        files=list((self.root/"state").rglob("conversation_full.json"))
        self.assertTrue(files)
        for file in files: self.assertNotIn(DUMMY_KEY,file.read_text())
        self.assertNotIn(DUMMY_KEY,json.dumps(self.events))

    def test_windows_utf8_prompt_roundtrip_preserves_chinese_context(self):
        prompt="继续核对本任务的模型验收结果与并发测试。"
        self.run_turn(prompt)
        self.assertEqual(self.events[-1]["params"]["turn"]["status"],"completed")
        history=json.loads(next((self.root/"state").rglob("conversation.json")).read_text())
        self.assertEqual(history["inputs"],[prompt])
        self.assertEqual(self.environments[0]["PYTHONIOENCODING"],"utf-8")

    def test_active_followup_rejected_and_interrupt_owns_only_fixture_child(self):
        self.client.request("turn/start",{"threadId":self.thread,"input":[{"type":"text","text":"slow"}]})
        child=self.client._child
        with self.assertRaises(SessionError): self.client.request("turn/steer",{"input":[]})
        with self.assertRaises(SessionError): self.client.request("turn/interrupt",{"threadId":"wrong","turnId":self.client._turn_id})
        stopped=[]
        self.client._stop_process=lambda owned:(stopped.append(owned),owned.terminate())
        self.client.request("turn/interrupt",{"threadId":self.thread,"turnId":self.client._turn_id})
        self.client._reader.join(5)
        self.assertEqual(stopped,[child])
        self.assertEqual(self.events[-1]["params"]["turn"]["status"],"interrupted")

    def test_secret_prompt_and_state_inside_worktree_rejected(self):
        with self.assertRaises(SessionError): self.run_turn("leak "+DUMMY_KEY)
        self.client.state_dir=self.cwd/"private"
        with self.assertRaises(SessionError): self.run_turn("complete")
        self.assertEqual(self.commands,[])

    def test_live_activity_stays_in_memory_and_clears_when_the_turn_ends(self):
        self.client.request("turn/start", {"threadId": self.thread, "input": [{"type": "text", "text": "slow"}]})
        phases = set()
        deadline = time.time() + 8
        while time.time() < deadline and self.client.active:
            value = self.client.live()
            if value:
                phases.add(value["phase"])
                self.assertNotIn(DUMMY_KEY, json.dumps(value))
            time.sleep(0.1)
        # The worker announces the phase right after init and keeps it fresh
        # with heartbeats while the native turn blocks.
        self.assertIn("starting", phases)
        self.client.request("turn/interrupt", {"threadId": self.thread, "turnId": self.client._turn_id})
        self.client._reader.join(6)
        self.assertIsNone(self.client.live())
        # Activity is a display hint only: it never reaches the session events.
        self.assertNotIn("activity", json.dumps(self.events))

    def test_live_activity_validation_rejects_unknown_shapes_and_keeps_tool_names(self):
        client = self.client
        client._turn_id = "t" * 32
        for invalid in ({"phase": "bogus", "iteration": 0},
                        {"phase": "thinking", "iteration": True},
                        {"phase": "thinking", "iteration": -1},
                        {"phase": "thinking", "iteration": 0, "heartbeat": 1},
                        {"phase": "thinking", "iteration": 0, "names": "Shell"}):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                client._track(invalid)
        self.assertIsNone(client._live)
        client._track({"phase": "tools", "iteration": 2, "names": ["Shell", DUMMY_KEY, "bad name", 5]})
        self.assertEqual(client._live["names"], ["Shell"])
        # A heartbeat carries no names; a long tool call must stay visible.
        client._track({"phase": "tools", "iteration": 2, "heartbeat": True})
        self.assertEqual(client._live["names"], ["Shell"])
        client._track({"phase": "thinking", "iteration": 3})
        self.assertEqual(client._live["names"], [])
        client._track({"phase": "tools", "iteration": 3, "heartbeat": True})
        self.assertEqual(client._live["names"], [])
        # No reader thread is running, so nothing is reported as live.
        self.assertIsNone(client.live())

    def test_availability_imports_only_without_agent_or_api(self):
        explicit = flagscale_availability(sys.executable, agent_path=str(self.package))
        self.assertTrue(explicit["available"])
        self.assertEqual(explicit["version"], "0.0.1")
        calls=[]
        def runner(command,**kwargs):
            calls.append((command,kwargs))
            self.assertNotIn(KEY_ENV,kwargs["env"])
            if command[-1]=="--version":
                return subprocess.CompletedProcess(command,0,"FlagScale Agent 0.0.1","")
            bootstrap=("import sys,runpy;sys.path.insert(0,"+repr(str(self.package))+");"
                       "sys.argv="+repr(command[2:])+";runpy.run_path("+repr(command[2])+",run_name='__main__')")
            return subprocess.run([sys.executable,"-B","-c",bootstrap],**kwargs)
        value=flagscale_availability(sys.executable,"optional-cli",runner=runner)
        self.assertTrue(value["available"])
        self.assertEqual(value["version"],"0.0.1")
        self.assertEqual(calls[0][0],["optional-cli","--version"])
        self.assertFalse((self.root/"state").exists())
        bad=lambda command,**kwargs:subprocess.CompletedProcess(command,1,"",DUMMY_KEY)
        failed=flagscale_availability(sys.executable,runner=bad)
        self.assertFalse(failed["available"])
        self.assertNotIn(DUMMY_KEY,json.dumps(failed))
        fixture=self.package / "flagscale_agent/react/fixture.py"
        fixture.write_text(NATIVE.replace("def run(self, single_shot_query=None):", "def run(self, query=None):"),encoding="utf-8")
        self.assertFalse(flagscale_availability(sys.executable,runner=runner)["available"])


PROTOCOL = r'''
import json,sys
request=json.loads(sys.stdin.readline())
kind=request['prompt']
def emit(type, **kwargs):
    print(json.dumps({'type':type,'thread_id':request['thread_id'],'turn_id':request['turn_id'],**kwargs}),flush=True)
if kind=='missing': sys.exit(0)
if kind=='bad-json':
    print('not json'); sys.exit(0)
if kind=='early-activity': emit('activity',phase='thinking',iteration=0)
emit('init',native_session_id='1234abcd')
if kind=='wrong-id':
    request['thread_id']='wrong'
if kind=='duplicate-init': emit('init',native_session_id='1234abcd')
if kind=='bad-activity': emit('activity',phase='bogus',iteration=0)
if kind=='activity': emit('activity',phase='tools',iteration=1,names=['Shell'])
if kind=='invalid-success': emit('result',status='completed',stop_reason='iteration_limit',native_session_id='1234abcd')
else: emit('result',status='completed',stop_reason='task_complete',native_session_id='1234abcd')
if kind=='duplicate-result': emit('result',status='completed',stop_reason='task_complete',native_session_id='1234abcd')
if kind=='exit-error': sys.exit(1)
'''


class ProtocolTest(unittest.TestCase):
    def test_missing_malformed_identity_and_false_completion_fail_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory); worktree=root/"worktree"; worktree.mkdir()
            worker=root/"fixture.py"; worker.write_text(PROTOCOL)
            store=store_at(root/"settings"); store.update({"api_key":DUMMY_KEY})
            for kind in ("missing","bad-json","wrong-id","duplicate-init","invalid-success","duplicate-result","exit-error"):
                with self.subTest(kind=kind):
                    events=[]
                    client=FlagScaleClient(sys.executable,worktree,events.append,settings=store.runtime(),state_dir=root/"state",worker_path=worker)
                    try:
                        thread=client.request("thread/start",{})["thread"]["id"]
                        client.request("turn/start",{"threadId":thread,"input":[{"type":"text","text":kind}]})
                        client._reader.join(5)
                        self.assertEqual(events[-1]["params"]["turn"]["status"],"failed")
                    finally: client.close()

    def test_activity_records_are_validated_and_never_replace_the_result(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory); worktree=root/"worktree"; worktree.mkdir()
            worker=root/"fixture.py"; worker.write_text(PROTOCOL)
            store=store_at(root/"settings"); store.update({"api_key":DUMMY_KEY})
            for kind, status in (("bad-activity","failed"),("early-activity","failed"),("activity","completed")):
                with self.subTest(kind=kind):
                    events=[]
                    client=FlagScaleClient(sys.executable,worktree,events.append,settings=store.runtime(),state_dir=root/"state",worker_path=worker)
                    try:
                        thread=client.request("thread/start",{})["thread"]["id"]
                        client.request("turn/start",{"threadId":thread,"input":[{"type":"text","text":kind}]})
                        client._reader.join(5)
                        self.assertEqual(events[-1]["params"]["turn"]["status"],status)
                        self.assertIsNone(client.live())
                    finally: client.close()


class NativeCompatibilityTest(unittest.TestCase):
    @unittest.skipUnless(os.name == "nt", "Windows session lock bridge")
    def test_windows_lock_is_exclusive_and_released_on_process_exit(self):
        from fl_dashboard.agents.flagscale_worker import prepare_native_runtime
        # Keep the shim confined to this test; the dashboard must not import it.
        previous = sys.modules.pop("fcntl", None)
        try:
            prepare_native_runtime()
            import fcntl
            with tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "session.lock"
                fd = os.open(path, os.O_CREAT | os.O_RDWR)
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    # Match upstream's truncate/write sequence while locked.
                    os.truncate(fd, 0)
                    os.write(fd, b'{"pid":1}')
                    bootstrap = ("import os;from fl_dashboard.agents.flagscale_worker import prepare_native_runtime;"
                                 "prepare_native_runtime();import fcntl;"
                                 "fd=os.open("+repr(str(path))+",os.O_RDWR);"
                                 "fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)")
                    denied = subprocess.run([sys.executable,"-c",bootstrap],capture_output=True)
                    self.assertNotEqual(denied.returncode, 0)
                    fcntl.flock(fd, fcntl.LOCK_UN)
                    acquired = subprocess.run([sys.executable,"-c",bootstrap],capture_output=True)
                    self.assertEqual(acquired.returncode, 0, acquired.stderr)
                    # Child exited without unlock: the OS must release its lock.
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    fcntl.flock(fd, fcntl.LOCK_UN)
                finally:
                    os.close(fd)
        finally:
            sys.modules.pop("fcntl", None)
            if previous is not None:
                sys.modules["fcntl"] = previous

    @unittest.skipUnless(os.environ.get("FLFLOW_TEST_FLAGSCALE_PYTHON"), "optional real upstream installation")
    def test_installed_upstream_worker_without_network(self):
        python = os.environ["FLFLOW_TEST_FLAGSCALE_PYTHON"]
        self.assertTrue(flagscale_availability(python)["available"])
        worker = Path(__file__).resolve().parents[1] / "fl_dashboard/agents/flagscale_worker.py"
        runtime = worker.parents[2] / "runs"
        runtime.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=runtime) as directory:
            root = Path(directory)
            cwd = root / "worktree"
            cwd.mkdir()
            # Only replace the LLM transport. Constructor, guards, real kernel,
            # history, session locks, skills and single-shot lifecycle are native.
            bootstrap = '''import runpy,sys
from unittest.mock import patch
worker=sys.argv[1]
bridge=runpy.run_path(worker,run_name='bridge')
bridge['prepare_native_runtime']()
from flagscale_agent.react.agent import WorkerAgent
response={'content':'Native bridge smoke check. [TASK_COMPLETE]\\n_override_reason: no changes requested', 'tool_calls':None}
with patch.object(WorkerAgent,'_call_llm_stream',return_value=(response,{'input_tokens':10,'output_tokens':5})):
    sys.exit(bridge['main']())
'''
            request = {"schema_version":1,"thread_id":"12345678-1234-1234-1234-123456789abc",
                       "turn_id":"a"*32,"prompt":"Report readiness; no shell commands or changes.",
                       "settings":validate_flagscale_settings({}),"state_dir":str(root/"state")}
            from fl_dashboard.agents.claude_agent import process_environment
            env = process_environment()
            env.update({KEY_ENV:DUMMY_KEY,"PYTHONUTF8":"1","PYTHONIOENCODING":"utf-8"})
            result = subprocess.run([python,"-B","-c",bootstrap,str(worker)],input=json.dumps(request),
                                    capture_output=True,text=True,encoding="utf-8",env=env,cwd=cwd,timeout=60)
            self.assertEqual(result.returncode,0,result.stderr+result.stdout)
            records = [json.loads(line) for line in result.stdout.splitlines()]
            self.assertEqual(records[0]["type"],"init")
            self.assertEqual(records[-1]["status"],"completed",records)
            self.assertNotIn(DUMMY_KEY,result.stdout+result.stderr)
            self.assertTrue(list((root/"state").rglob("conversation.json")))
            self.assertEqual(list(cwd.iterdir()),[])


class ManagerTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); self.root=Path(self.temp.name)
        self.repo=self.root/"plugin"; self.repo.mkdir()
        self.git("init","-b","main"); self.git("config","user.name","Test"); self.git("config","user.email","test@example.test")
        (self.repo/"README.md").write_text("source\n"); self.git("add","."); self.git("commit","-m","base")
        self.package=native_fixture(self.root)
        self.store=store_at(self.root/"settings"); self.store.update({"api_key":DUMMY_KEY})
        self.prompts=[]
        def factory(python,cwd,callback,**kwargs):
            def launch(command,**options):
                bootstrap="import sys,runpy;sys.path.insert(0,"+repr(str(self.package))+");runpy.run_path("+repr(command[-1])+",run_name='__main__')"
                return subprocess.Popen([sys.executable,"-B","-c",bootstrap],**options)
            client=FlagScaleClient(python,cwd,callback,**kwargs,popen=launch)
            original=client.request
            def request(method,params):
                if method=="turn/start": self.prompts.append(params["input"][0]["text"])
                return original(method,params)
            client.request=request
            return client
        self.config={"repo":str(self.repo),"branch":"main","engine":"sglang","sessions_dir":"runs/flagscale-sessions"}
        self.manager=FlagScaleSessionManager(self.config,self.root,self.store,flagscale_client_factory=factory,
                                              availability_checker=lambda *args:{"available":True,"error":None,**CAPABILITIES})
        self.payload={"provider":"flagscale","backend":"cuda","ssh_alias":"gpu_demo","remote_workspace":"/work/plugin","branch":"main"}

    def git(self,*args):
        return subprocess.check_output(["git","-C",str(self.repo),*args],stderr=subprocess.STDOUT,text=True).strip()

    def tearDown(self):
        self.manager.close()
        for worktree in (self.root/"runs/flagscale-sessions/worktrees").glob("*"):
            self.git("worktree","remove","--force",str(worktree))
        self.temp.cleanup()

    def settle(self,session_id):
        self.manager._workers[session_id].join(6)
        self.manager._clients[session_id]._reader.join(6)
        return self.manager._copy(session_id)

    def test_device_precision_prompt_does_not_request_upgrades_or_pr_work(self):
        session = dict(self.payload, id='a'*32, commit='b'*40, worktree=str(self.repo),
                       workflow_kind='precision_check', work_branch='test', model_paths={},
                       goal='Compare the candidate against vanilla SGLang')
        prompt = self.manager._prompt(session)
        self.assertIn('infer-precision-check', prompt)
        self.assertIn('固定前缀数值比对', prompt)
        self.assertIn('tmux', prompt)
        self.assertIn(session['goal'], prompt)
        self.assertNotIn('版本适配', prompt)
        self.assertNotIn('最后检查关联 PR', prompt)

    def test_standalone_workflow_local_session_without_machine(self):
        with self.assertRaises(SessionError):
            self.manager.create({**self.payload, "local_only": True})
        payload = dict(provider="flagscale", local_only=True, branch="main", goal="Review the local plan")
        session = self.manager.create(payload)
        self.assertFalse(session["machine_reserved"])
        self.assertFalse(session["ssh_alias"])
        self.assertFalse(session["preflight_required"])
        self.assertIn(payload["goal"], session["prompt"])
        self.assertTrue(Path(session["worktree"]).is_dir())
        self.manager.start(session["id"])
        done = self.settle(session["id"])
        self.assertEqual(done["status"], "completed")
        self.assertTrue(done["flagscale_session_id"])
        self.assertEqual(len(self.prompts), 1)

    def test_connection_check_saves_only_verified_key_and_never_forwards_saved_key(self):
        (self.package / "flagscale_agent/react/providers.py").write_text("""
class Provider:
    def __init__(self, key):
        self.key = key
    def chat_stream(self, messages, tools):
        assert not tools and messages == [{'role':'user','content':'Reply OK.'}]
        if self.key != 'replacement-for-test':
            raise RuntimeError('Error code: 401 - ' + self.key)
        yield {'type':'text','content':'OK'}
def get_provider(provider, model, key, base, tokens):
    return Provider(key)
""", encoding="utf-8")
        self.store.update({"agent_path": str(self.package)})
        with self.assertRaisesRegex(SessionError, "401") as failed:
            self.manager.check_connection({"api_key": "invalid-key-for-test"})
        self.assertNotIn("invalid-key-for-test", str(failed.exception))
        self.assertEqual(self.store.runtime()["api_key"], DUMMY_KEY)
        with patch("subprocess.run") as runner:
            with self.assertRaisesRegex(SessionError, "服务地址"):
                self.manager.check_connection({"base_url": "https://other.example"})
            runner.assert_not_called()
        reply = self.manager.check_connection({"api_key": "replacement-for-test"})
        self.assertEqual(reply, {"ok": True, "saved": True})
        self.assertEqual(self.store.runtime()["api_key"], "replacement-for-test")
        self.assertEqual(self.manager.check_connection({}), {"ok": True, "saved": False})
        self.assertEqual(self.prompts, [])

    def test_session_model_is_idle_only_and_can_follow_a_changed_default(self):
        session = self.manager.create(dict(provider="flagscale", local_only=True, branch="main", goal="Review"))
        sid = session["id"]
        for invalid in (None, DUMMY_KEY, "bad id"):
            with self.assertRaises(SessionError):
                self.manager.set_session_model(sid, invalid)
        with patch.dict(self.manager._get(sid), {"status": "running"}):
            with self.assertRaises(SessionError):
                self.manager.set_session_model(sid, "model-b")
        self.manager.set_session_model(sid, "model-b")
        self.store.update({"model": "new-default"})
        self.manager.set_session_model(sid, "")
        self.manager.start(sid)
        self.assertEqual(self.settle(sid)["model"], "new-default")

    def test_model_discovery_uses_provider_auth_without_mutating_settings(self):
        before = self.store.snapshot()
        with patch("fl_dashboard.agents.flagscale_adapter.http.client.HTTPSConnection") as connect:
            conn = connect.return_value
            response = conn.getresponse.return_value
            response.status = 200
            response.read.return_value = json.dumps({"data": [
                {"id": "lab/model-A"}, {"id": "lab/model-A"}, {"id": "bad id"}, {"id": DUMMY_KEY},
                None, "beta:2"]}).encode()
            self.assertEqual(self.manager.list_models({})["models"], [{"id": "lab/model-A"}, {"id": "beta:2"}])
            conn.request.assert_called_with("GET", "/v1/models", headers={
                "x-api-key": DUMMY_KEY, "anthropic-version": "2023-06-01"})
            draft = {"base_url": "https://new.example/compat/v1/", "llm_provider": "openai"}
            with self.assertRaisesRegex(SessionError, "重新填写"):
                self.manager.list_models(draft)
            connect.assert_called_once()
            response.read.return_value = b'{"models":["alpha"]}'
            draft["api_key"] = "new-dummy-key"
            self.assertEqual(self.manager.list_models(draft)["models"], [{"id": "alpha"}])
            conn.request.assert_called_with("GET", "/compat/v1/models", headers={"Authorization": "Bearer new-dummy-key"})
            response.read.return_value = DUMMY_KEY.encode()
            for status in (200, 302, 401, 403, 429):
                response.status = status
                with self.assertRaises(SessionError) as error:
                    self.manager.list_models({})
                self.assertNotIn(DUMMY_KEY, str(error.exception))
                if status == 401:
                    self.assertIn("401", str(error.exception))
            self.assertEqual(connect.call_count, 7)
        self.assertEqual(self.store.snapshot(), before)
        self.assertEqual(self.store.runtime()["api_key"], DUMMY_KEY)

    def test_flagscale_archive_is_durable_read_only_and_separate_from_trash(self):
        manager = self.manager
        session = manager.create(dict(provider="flagscale", local_only=True, branch="main", goal="Review"))
        sid = session["id"]
        for status in ("starting", "running", "interrupting", "waiting_approval"):
            with patch.dict(manager._get(sid), {"status": status}):
                with self.assertRaises(SessionError):
                    manager.manage_conversation(sid, "archive", {})
        for title in (DUMMY_KEY, " ", "x"*81, "x\ny"):
            with self.assertRaises(SessionError):
                manager.manage_conversation(sid, "rename", {"title": title})
        manager.manage_conversation(sid, "rename", {"title": "本地检查"})
        with patch.object(manager, "_save", side_effect=OSError()):
            with self.assertRaises(SessionError):
                manager.manage_conversation(sid, "archive", {})
        self.assertFalse(manager.conversation(sid)["archived"])
        manager.manage_conversation(sid, "archive", {})
        self.assertEqual(manager.allocation_sessions(), [])
        self.assertEqual(manager.snapshot()["sessions"], [])
        self.assertEqual(manager.snapshot()["deleted_sessions"], [])
        with self.assertRaises(SessionError):
            manager.start(sid)
        with self.assertRaises(SessionError):
            manager.message(sid, "do not start")
        with self.assertRaises(SessionError):
            manager.set_session_model(sid, "other")
        reopened = FlagScaleSessionManager(self.config, self.root, self.store)
        self.addCleanup(reopened.close)
        view = reopened.conversation(sid)
        self.assertTrue(view["archived"])
        self.assertFalse(view["can_send"])
        self.assertEqual(view["title"], "本地检查")
        self.assertTrue(Path(session["worktree"]).is_dir())
        reopened.manage_conversation(sid, "restore", {})
        self.assertTrue(reopened.conversation(sid)["can_send"])
        self.assertFalse(self.prompts)
        with patch.dict(reopened._get(sid, include_deleted=True), {"status": "running"}):
            with self.assertRaises(SessionError):
                reopened.manage_conversation(sid, "delete", {})
        reopened.manage_conversation(sid, "delete", {})
        self.assertEqual(reopened.conversations(), [])
        self.assertTrue(reopened.workflow_statuses()[0]["archived"])
        reopened.manage_conversation(sid, "delete", {})
        purged = FlagScaleSessionManager(self.config, self.root, self.store)
        self.addCleanup(purged.close)
        self.assertEqual(purged.conversations(), [])
        reopened.delete(sid)
        self.assertFalse(reopened.conversations())
        with self.assertRaises(SessionError):
            reopened.manage_conversation(sid, "restore", {})

    def test_web_only_workflow_without_harness_or_device(self):
        from http.client import HTTPConnection
        from fl_dashboard.projects.project_registry import ProjectContext, ProjectRegistry
        from fl_dashboard.services.flflow import make_server
        path = self.root / "flagscale_agent/skills/infer-sglang-plugin-upgrade/SKILL.md"
        path.parent.mkdir(parents=True)
        path.write_text("test skill", encoding="utf-8")
        project = ProjectContext("sglang", "SGLang", engine_name="sglang", sessions=self.manager)
        server = make_server(None, "127.0.0.1", 0, registry=ProjectRegistry([project]))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def request(endpoint, payload=None):
            conn = HTTPConnection("127.0.0.1", server.server_port, timeout=15)
            try:
                conn.request("POST" if payload is not None else "GET", endpoint + "?project=sglang",
                             json.dumps(payload) if payload is not None else None, {"Content-Type": "application/json"})
                res = conn.getresponse()
                data = json.loads(res.read())
                self.assertEqual(res.status, 200, data.get("error"))
                return data
            finally:
                conn.close()
        self.assertFalse(request("/api/workflow-runs")["harness_online"])
        self.assertNotIn("pr_format", request("/api/workflow-runs"))
        with patch("fl_dashboard.agents.flagscale_adapter._discover_models", return_value=[{"id": "first"}]):
            self.assertEqual(request("/api/flagscale/models", {})["models"], [{"id": "first"}])
        with patch.dict(os.environ, {"FL_FLAGSCALE_AGENT_PATH": str(self.root)}):
            session = request("/api/codex-sessions", dict(provider="flagscale", branch="main",
                profile_id="", start=True, goal="Review the local plan", session_model="first",
                workflow=dict(request_id="a"*32, kind="version_upgrade")))
        self.assertEqual(self.settle(session["id"])["status"], "completed")
        row, = request("/api/workflow-runs")["runs"]
        self.assertEqual(row["task_id"], session["id"])
        self.assertEqual(row["status"], "waiting_approval")
        self.assertIn(str(path.resolve()), self.prompts[0])
        endpoint = "/api/flagscale-sessions/" + session["id"]
        view = request(endpoint)
        self.assertEqual(view["session_model"], "first")
        self.assertEqual(self.manager._clients[session["id"]]._settings["model"], "first")
        default = self.store.snapshot()["model"]
        self.assertEqual(view["default_model"], default)
        self.assertEqual(view["id"], session["id"])
        self.assertTrue(view["flagscale_session_id"])
        self.assertEqual(view["messages"][0]["text"], "Review the local plan")
        self.assertNotIn(DUMMY_KEY, json.dumps(view))
        self.assertNotIn("worktree", view)
        self.assertNotIn("events", view)
        self.assertEqual(len(self.prompts), 1)
        conn = HTTPConnection("127.0.0.1", server.server_port, timeout=10)
        conn.request("GET", "/tasks?project=sglang&session=" + session["id"])
        redirect = conn.getresponse()
        self.assertEqual(redirect.status, 302)
        self.assertEqual(redirect.getheader("Location"), "/sessions?project=sglang&session=" + session["id"])
        conn.close()
        request(endpoint + "/rename", {"title": "Review"})
        request(endpoint + "/archive", {})
        self.assertTrue(request(endpoint + "/archive", {})["archived"])
        self.assertEqual(request("/api/workflow-runs")["runs"], [])
        archived, = request("/api/flagscale-sessions")["sessions"]
        self.assertTrue(archived["archived"])
        self.assertEqual(archived["title"], "Review")
        self.assertEqual(archived["project_id"], "sglang")
        self.assertFalse(set(archived) & {"messages", "events", "prompt", "goal", "worktree", "api_key"})
        self.assertEqual(request(endpoint)["messages"], view["messages"])
        self.assertFalse(request(endpoint)["can_send"])
        self.assertFalse(request(endpoint + "/restore", {})["archived"])
        restored, = request("/api/workflow-runs")["runs"]
        self.assertEqual(restored["status"], "waiting_approval")
        self.assertEqual(restored["run_id"], row["run_id"])
        self.assertEqual(request(endpoint + "/model", {"session_model": "second"})["session_model"], "second")
        self.assertEqual(request(endpoint)["model"], "first")
        self.assertEqual(len(self.prompts), 1)
        reply = request(endpoint + "/message", {"text": "Only check the plan"})
        self.assertEqual(reply["id"], session["id"])
        self.assertEqual(self.settle(session["id"])["status"], "completed")
        followup = request(endpoint)
        self.assertEqual(followup["model"], "second")
        self.assertEqual(self.manager._clients[session["id"]]._settings["model"], "second")
        self.assertEqual(request(endpoint + "/model", {"session_model": ""})["session_model"], "")
        self.assertEqual(self.store.snapshot()["model"], default)
        self.assertIn("Only check the plan", [m["text"] for m in followup["messages"]])
        self.assertEqual(len(self.prompts), 2)

    def test_distinct_provider_store_policy_and_no_secret_in_persistence(self):
        for model in ("bad id", None, DUMMY_KEY, {"api_key": "secret"}):
            with self.assertRaises(SessionError):
                self.manager.create({**self.payload, "session_model": model})
        for payload in ({**self.payload,"provider":"codex"},{**self.payload,"api_key":DUMMY_KEY},
                        {**self.payload,"goal":"accidental "+DUMMY_KEY}):
            with self.assertRaises(SessionError): self.manager.create(payload)
        session=self.manager.create(self.payload)
        self.assertEqual(session["provider"],"flagscale")
        self.assertIn("FlagScale Agent",session["prompt"])
        self.assertIn("AGENTS.md",session["prompt"])
        self.manager._launch(session["id"],"complete")
        self.assertEqual(self.settle(session["id"])["status"],"completed")
        self.assertNotIn(DUMMY_KEY,json.dumps(self.manager.snapshot()))
        for file in self.manager.root.rglob("*.json*"):
            self.assertNotIn(DUMMY_KEY,file.read_text(encoding="utf-8"))

    def test_limit_status_is_waiting_input_and_followup_has_real_task_context(self):
        session=self.manager.create(self.payload)
        self.manager._launch(session["id"],"limit")
        waiting=self.settle(session["id"])
        self.assertEqual(waiting["status"],"waiting_input")
        self.assertEqual(waiting["flagscale_result"]["stop_reason"],"iteration_limit")
        self.manager.message(session["id"],"check the previous evidence")
        resumed=self.settle(session["id"])
        self.assertEqual(resumed["status"],"completed")
        self.assertEqual(resumed["worktree"],waiting["worktree"])
        self.assertNotEqual(resumed["flagscale_session_id"],waiting["flagscale_session_id"])
        self.assertIn(session["prompt"],self.prompts[-1])
        self.assertIn("上一轮结果",self.prompts[-1])
        self.assertIn("check the previous evidence",self.prompts[-1])
        self.assertNotIn(DUMMY_KEY,self.prompts[-1])

    def test_peer_machine_reservation_blocks_flagscale_and_old_owner_rejected(self):
        class ExistingOwner:
            def allocation_sessions(self):
                return [{"id":"legacy","status":"waiting_approval","ssh_alias":"gpu_demo","ssh_connection":None}]
        self.manager.peer_managers=[self.manager,ExistingOwner()]
        with self.assertRaises(SessionError): self.manager.create(self.payload)
        self.assertEqual(self.manager.snapshot()["sessions"],[])
        with self.assertRaises(SessionError): FlagScaleSessionManager({**self.config,"sessions_api_url":"http://127.0.0.1:1234"},self.root,self.store)
        codex=CodexSessionManager({**self.config,"sessions_dir":"runs/codex-only"},self.root)
        try:
            with self.assertRaises(SessionError): codex.create(self.payload)
        finally: codex.close()

    def test_unconfigured_health_and_monitor_policy_do_not_start_agent(self):
        self.store.update({"delete_api_key":True})
        self.assertFalse(self.manager.snapshot()["agent_settings"]["configured"])
        self.assertFalse(self.manager.health()["configured"])
        with self.assertRaises(SessionError): self.manager.create(self.payload)
        self.assertEqual(self.prompts,[])
        self.store.update({"api_key":DUMMY_KEY})
        self.manager.backend_task_policies=self.manager._task_policies({"cuda":{"branch":"main","mode":"monitor","reason":"fixture"}})
        with self.assertRaises(SessionError): self.manager.create(self.payload)
        self.assertEqual(self.prompts,[])

    def test_multiple_followups_retain_earlier_user_requirements(self):
        session=self.manager.create(self.payload)
        self.manager._launch(session["id"],"complete")
        self.settle(session["id"])
        self.manager.message(session["id"],"first user requirement")
        self.settle(session["id"])
        self.manager.message(session["id"],"second user requirement")
        self.settle(session["id"])
        self.assertIn("first user requirement",self.prompts[-1])
        self.assertIn("second user requirement",self.prompts[-1])

    def test_conversation_reports_live_activity_only_while_a_turn_runs(self):
        session=self.manager.create(self.payload)
        sid=session["id"]
        self.manager._launch(sid,"slow")
        seen=None
        deadline=time.time()+10
        while time.time()<deadline and not seen:
            seen=self.manager.conversation(sid).get("live")
            if not seen: time.sleep(0.1)
        self.assertIsNotNone(seen,"a running turn must report live activity")
        self.assertLessEqual(set(seen),{"phase","iteration","names","age_sec","elapsed_sec"})
        self.assertIn(seen["phase"],{"starting","thinking","answering","tools","finishing"})
        self.assertIsInstance(seen["iteration"],int)
        self.assertIsInstance(seen["age_sec"],int)
        self.assertIsInstance(seen["elapsed_sec"],int)
        # Elapsed time runs from the start of the turn, never from the last heartbeat.
        self.assertGreaterEqual(seen["elapsed_sec"],seen["age_sec"])
        view=self.manager.conversation(sid)
        self.assertEqual(view["prompt"],self.manager._get(sid)["prompt"])
        self.assertTrue(view["prompt"].strip())
        self.assertNotIn(DUMMY_KEY,json.dumps(seen))
        # Live activity is a display hint: it is never persisted.
        for file in self.manager.root.rglob("*.json*"):
            self.assertNotIn('"live"',file.read_text(encoding="utf-8"))
        self.manager.interrupt(sid)
        self.settle(sid)
        self.assertNotIn("live",self.manager.conversation(sid))

    def test_running_turn_accepts_a_steer_message_and_records_it_once(self):
        session=self.manager.create(self.payload)
        sid=session["id"]
        self.manager._launch(sid,"steerable")
        view=None
        deadline=time.time()+10
        while time.time()<deadline:
            view=self.manager.conversation(sid)
            if view.get("can_steer"): break
            time.sleep(0.05)
        self.assertTrue(view and view.get("can_steer"),"a running turn must accept steering")
        self.assertFalse(view["can_send"])
        self.manager.message(sid,"补充：只检查本地改动")
        self.assertEqual(self.settle(sid)["status"],"completed")
        done=self.manager.conversation(sid)
        self.assertFalse(done["can_steer"])
        texts=[message["text"] for message in done["messages"]]
        self.assertIn("补充：只检查本地改动",texts)
        self.assertTrue(any("【用户补充】补充：只检查本地改动" in text for text in texts))
        events=self.manager._get(sid)["events"]
        self.assertEqual(sum(1 for event in events if event.get("method")=="dashboard/message"),1)
        self.assertNotIn(DUMMY_KEY,json.dumps(done))

    def test_waiting_input_projection_never_exposes_a_freed_machine_lease(self):
        session=self.manager.create(self.payload)
        sid=session["id"]
        with self.manager._lock:
            stored=self.manager._get(sid)
            stored.update(status="running",thread_id="12345678-1234-1234-1234-123456789abc",turn_id="fixture",
                          flagscale_result={"status":"waiting_input","stop_reason":"iteration_limit"})
        base_processed,release,observer_started,observer_done=(threading.Event() for _ in range(4))
        original=CodexSessionManager._event
        def pause_after_base(manager,*args):
            original(manager,*args)
            base_processed.set()
            release.wait(3)
        observations=[]
        def observe():
            observer_started.set()
            observations.extend(self.manager.allocation_sessions())
            observer_done.set()
        with patch.object(CodexSessionManager,"_event",pause_after_base):
            event_thread=threading.Thread(target=self.manager._event,args=(sid,{"method":"turn/completed","params":{
                "threadId":stored["thread_id"],"turn":{"id":"fixture","status":"failed","error":None}}}))
            event_thread.start()
            self.assertTrue(base_processed.wait(3))
            observer=threading.Thread(target=observe); observer.start()
            self.assertTrue(observer_started.wait(3))
            self.assertFalse(observer_done.wait(.05))
            release.set(); event_thread.join(3); observer.join(3)
        self.assertTrue(observer_done.is_set())
        self.assertEqual(observations[0]["status"],"waiting_input")


if __name__ == "__main__":
    unittest.main()
