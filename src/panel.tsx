import {
  Button as Button6,
  Callout as Callout4,
  plugin as plugin2,
  read as read7,
  Row as Row6,
  Spinner as Spinner3,
  Stack as Stack6,
  Tab,
  Tabs,
  Text as Text6
} from "orca";

import {
  atom as atom4,
  Badge as Badge3,
  Box as Box4,
  Button as Button4,
  Callout as Callout2,
  CodeView as CodeView3,
  Collapsible as Collapsible3,
  Heading,
  IconButton as IconButton2,
  Input as Input4,
  read as read5,
  RelativeTime as RelativeTime2,
  Row as Row4,
  Select as Select3,
  set as set5,
  Stack as Stack4,
  Switch as Switch3,
  Text as Text4
} from "orca";

var agentNames = {
  codex: "Codex",
  antigravity: "Antigravity",
  cursor: "Cursor",
  pi: "Pi",
  dsh: "DSH",
  opencode: "OpenCode",
  claude: "Claude",
  gemini: "Gemini",
  kimi: "Kimi",
  kiro: "Kiro"
};
var providerIds = Object.keys(agentNames);

import {
  atom as atom2,
  Badge,
  Box as Box2,
  Button as Button2,
  Checkbox,
  Collapsible,
  Input as Input2,
  Progress as Progress2,
  RadioGroup,
  read as read3,
  Row as Row2,
  Select,
  set as set3,
  Stack as Stack2,
  Switch,
  Text as Text2
} from "orca";

import {
  Box,
  Button,
  Callout,
  Code,
  CodeView,
  IconButton,
  Input,
  List,
  ListItem,
  Progress,
  read as read2,
  Row,
  set as set2,
  Spinner,
  Stack,
  Text
} from "orca";

import { atom, plugin, read, set } from "orca";
var poolAgents = ["codex", "cursor", "pi"];
var current = atom(null);
var failure = atom("");
var waiting = atom(false);
var revoking = atom(false);
var page = atom("work");
var view = atom({ at: "home" });
var confirm = atom("");
var invitation = atom("");
var deviceName = atom(null);
var address = atom("");
var port = atom(null);
var resume = atom(null);
var listening = atom(false);
var revealed = atom("");
var access = atom(null);
var limit = atom(null);
var usage = atom(null);
var pool = atom(null);
var busy = () => read(waiting);
var locked = () => read(waiting) || read(revoking);
var installing = (s) => s.updates.status === "installing";
var same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function poolOf(s, agent) {
  return agent === "codex" ? s.host.codexPool : s.host.profilePools[agent];
}
function pooled(s) {
  return poolAgents.filter((id) => (poolOf(s, id).accounts?.length ?? 0) > 1);
}
function draftAccess(s, id, agent) {
  const rule = s.host.devices.find((d) => d.id === id)?.access[agent];
  set(access, {
    mode: rule === "*" ? "all" : rule?.length ? "selected" : "off",
    selected: Array.isArray(rule) ? rule : [],
    query: "",
    page: 0
  });
}
function go(next) {
  set(view, next);
  set(confirm, "");
  set(revealed, "");
  set(limit, null);
  set(usage, null);
  set(pool, null);
  const s = read(current);
  if (next.at === "access" && s) draftAccess(s, next.id, next.agent);
  else set(access, null);
}
function open(next) {
  set(page, next);
  go({ at: "home" });
  if (next === "center") return discover();
}
function reconcile(old, s) {
  const at = read(view);
  if (at.at === "device" || at.at === "access") {
    const device = s.host.devices.find((d) => d.id === at.id);
    const before = old?.host.devices.find((d) => d.id === at.id);
    if (!device) go({ at: "home" });
    else {
      if (at.at === "access" && !same(before?.access[at.agent], device.access[at.agent]))
        draftAccess(s, at.id, at.agent);
      if (!same(before?.usage?.limit, device.usage?.limit)) set(limit, null);
    }
  }
  if (!same(old?.host.usage.settings, s.host.usage.settings)) set(usage, null);
  const editing = read(pool);
  if (editing) {
    const { enabled, ids } = poolOf(s, editing.agent);
    const before = old && poolOf(old, editing.agent);
    if (!pooled(s).includes(editing.agent) || !same([before?.enabled, before?.ids], [enabled, ids]))
      set(pool, null);
  }
}
function receive(s, force = false) {
  const old = read(current);
  if (!force && old && s.rev < old.rev) return;
  if (!old && s.client.status !== "online" && (s.host.running || s.host.autoStart && !s.client.saved))
    set(page, "center");
  if (s.client.status !== "idle" || s.client.saved) set(invitation, "");
  if (s.host.pending.length || s.host.invitation !== read(revealed)) set(revealed, "");
  if (old?.host.running && !s.host.running) set(resume, null);
  if (old && (s.client.status !== old.client.status || s.host.running !== old.host.running || s.native.grantId !== old.native.grantId || s.workspace?.path !== old.workspace?.path))
    set(confirm, "");
  reconcile(old, s);
  set(current, s);
}
function report(error) {
  const detail = error instanceof Error ? error.message : String(error);
  set(failure, detail.slice(0, 800) || "暂时无法连接插件，请刷新重试。");
}
async function discover(ctx) {
  const active = () => !ctx?.signal.aborted && read(page) === "center";
  try {
    const s = await plugin.request("bridge.discoverPools");
    if (active()) receive(s);
  } catch (error) {
    if (active()) report(error);
  }
}
async function act(action) {
  const revoke = action.type === "setFullAccess" && !action.fullAccess;
  if (read(revoking) || !revoke && read(waiting)) return false;
  const pending = revoke ? revoking : waiting;
  set(pending, true);
  set(failure, "");
  set(confirm, "");
  try {
    const before = read(current);
    const s = await plugin.request("bridge.act", action);
    receive(s, action.type === "refresh" && before === read(current));
    if (!s.error && action.type === "invite" && s.host.invitation) set(revealed, s.host.invitation);
    return !s.error;
  } catch (error) {
    report(error);
    return false;
  } finally {
    set(pending, false);
  }
}
async function refresh() {
  await act({ type: "refresh" });
  if (read(page) === "center") await discover();
}

function note(text, tone) {
  return <Text size="xs" muted={!tone} tone={tone}>
      {text}
    </Text>;
}
function refreshButton() {
  return <IconButton
    icon="refresh"
    label="刷新状态"
    size="sm"
    variant="ghost"
    disabled={busy()}
    onPress={refresh}
  />;
}
function back(title2, to, extra) {
  return <Row justify="between" gap="xs">
      <Row gap="xs">
        <Button size="sm" variant="ghost" onPress={() => go(to)}>
          ‹ 返回
        </Button>
        <Text weight="semibold" truncate>
          {title2}
        </Text>
      </Row>
      {extra}
    </Row>;
}
function entry(key, title2, onPress, aside, description) {
  return <Box key={key} direction="row" align="center" gap="xs">
      <Box grow minWidth={0}>
        <List label={title2}>
          <ListItem title={title2} description={description || void 0} onPress={onPress} />
        </List>
      </Box>
      {aside}
    </Box>;
}
var localName = (s) => read2(deviceName) ?? s.name;
function nameInput(s, edited) {
  return <Input
    label="本机名称"
    maxLength={40}
    value={localName(s)}
    disabled={busy()}
    onChange={(v) => {
      set2(deviceName, v);
      edited?.();
    }}
  />;
}
function confirming(key, title2, impact, run) {
  if (read2(confirm) !== key) return null;
  return <Callout tone="warning" title={title2 + "？"}>
      <Stack gap="xs">
        <Text size="sm">{impact}</Text>
        <Row gap="xs">
          <Button size="sm" variant="solid" tone="danger" disabled={busy()} onPress={run}>
            {"确认" + title2}
          </Button>
          <Button size="sm" variant="ghost" onPress={() => set2(confirm, "")}>
            取消
          </Button>
        </Row>
      </Stack>
    </Callout>;
}
function guarded(key, title2, impact, action, { beside, after } = {}) {
  return confirming(key, title2, impact, async () => {
    if (await act(action)) after?.();
  }) ?? <Row justify={beside ? "between" : "start"} gap="xs">
        {beside}
        <Button size="sm" variant="ghost" disabled={locked()} onPress={() => set2(confirm, key)}>
          {title2}
        </Button>
      </Row>;
}
function size(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KiB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MiB";
}
function preparation(s) {
  const { status: status2, received, total, message } = s.runtime;
  if (status2 === "ready") return null;
  if (status2 === "error")
    return <Callout tone="danger" title="Codex CLI 准备失败" icon="error">
        <Stack gap="xs">
          <Text size="sm">{message.slice(0, 800) || "请检查网络连接后重试。"}</Text>
          <Row>
            <Button size="sm" disabled={busy()} onPress={() => act({ type: "retryRuntime" })}>
              重试
            </Button>
          </Row>
        </Stack>
      </Callout>;
  if (status2 !== "downloading")
    return <Spinner
      label={message || (status2 === "verifying" ? "正在校验 Codex CLI" : "正在检查 Codex CLI")}
    />;
  const known = total > 0;
  return <Stack gap="xs">
      <Progress
    label="正在下载 Codex CLI"
    value={known ? Math.min(100, Math.floor(received / total * 100)) : void 0}
  />
      {note("已下载 " + size(received) + (known ? " / " + size(total) : ""))}
    </Stack>;
}
function parts(text) {
  const out = [];
  while (text.length > 4e3) {
    const nl = text.lastIndexOf("\n", 3999);
    const cut = nl > 2500 ? nl + 1 : /[\ud800-\udbff]/.test(text[3999]) ? 3999 : 4e3;
    out.push(text.slice(0, cut));
    text = text.slice(cut);
  }
  return [...out, text];
}
var approvals = (s) => s.sessions.map((session2) => approval(s, session2));
function approval(s, { approval: a, project }) {
  if (!a) return null;
  const edit = a.kind === "edit";
  const safe = !!a.command.trim() && !!a.cwd.trim() && !/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(
    a.command.replace(/\r\n/g, "\n") + a.cwd
  );
  const online = s.client.status === "online";
  const answer = (accept) => act({ type: "approve", id: a.id, accept });
  return <Callout
    key={a.id}
    tone="warning"
    title={edit ? "允许修改本机文件？" : "允许在本机执行此命令？"}
    icon={edit ? "edit" : "terminal"}
  >
      <Stack gap="sm">
        {parts(a.command).map((code, i) => <CodeView key={i} code={code} wrap maxHeight="none" />)}
        <Text size="xs">
          {project} · 目录 <Code>{a.cwd}</Code>
        </Text>
        {a.reason && <Text size="sm">{a.reason.slice(0, 2e3)}</Text>}
        {!safe ? note("内容或路径为空，或包含不可见字符，只能拒绝。", "danger") : note(edit ? "超时自动拒绝。" : "输出会发往中心。超时自动拒绝。")}
        <Row gap="xs">
          <Button
    variant="solid"
    tone="accent"
    size="sm"
    disabled={!safe || !online || busy()}
    onPress={() => answer(true)}
  >
            仅允许这一次
          </Button>
          <Button variant="outline" size="sm" disabled={busy()} onPress={() => answer(false)}>
            拒绝
          </Button>
        </Row>
      </Stack>
    </Callout>;
}

var period = atom2("today");
var periods = [
  { value: "today", label: "今日" },
  { value: "seven", label: "近 7 天" },
  { value: "month", label: "本月" }
];
var needs = {
  codex: "使用中心登录的 Codex。",
  antigravity: "中心需登录 Antigravity CLI 1.6.3。",
  cursor: "使用中心自建命令，由脚本控制网络、代理和登录。",
  pi: "中心需安装并登录 Pi 1.8.0。",
  dsh: "使用中心 Comate 的 Zulu 1.8.1。",
  opencode: "中心需全局安装 OpenCode 1.19.6。",
  claude: "中心需登录 Claude Code 2.1.347。",
  gemini: "中心使用 Gemini API，需 GEMINI_API_KEY。",
  kimi: "中心使用 Moonshot API，需 MOONSHOT_API_KEY。",
  kiro: "中心需登录 Kiro CLI 3.13.0。"
};
function tokens({
  reported,
  turns,
  tokens: n
}) {
  if (!reported) return "Token 未知";
  const amount = n >= 1e4 ? Math.round(n / 1e3) / 10 + " 万" : String(n);
  return (reported < turns ? "已知 " : "") + amount + " Token";
}
function updatePhase(d) {
  const u = d.update;
  if (!u?.version) return "offline";
  return d.online || u.phase === "installing" ? u.phase : "offline";
}
function update(s, d) {
  const u = d.update;
  if (!u?.version) return d.online ? note("没有上报插件版本，请在工作机手动更新插件。", "warning") : null;
  const phase = updatePhase(d);
  const target = u.target && u.target !== u.version ? u.target : "";
  const allowed = s.host.running && d.online && u.canUpdate && !!target && (phase === "available" || phase === "error");
  const label = {
    current: "已是最新",
    available: target && "可更新到 " + target,
    disabled: "需先在工作机手动更新",
    newer: "高于中心版本",
    unavailable: "中心没有可用的更新包",
    requesting: "已请求更新",
    downloading: "下载中 " + u.percent + "%",
    waiting: "等待工作机空闲",
    installing: d.online ? "正在安装" : "等待重连",
    error: "更新失败",
    offline: ""
  }[phase];
  return <Stack2 gap="xs">
      <Row2 justify="between" gap="xs">
        {note(
    "插件 " + u.version + (label ? " · " + label : ""),
    phase === "error" ? "danger" : void 0
  )}
        {allowed && <Button2
    size="sm"
    variant="outline"
    tooltip={"工作机空闲时安装 " + target + "，随后重载插件。"}
    disabled={locked()}
    onPress={() => act({ type: "updateDevice", id: d.id, current: u.version, target })}
  >
            {phase === "error" ? "重试" : "更新"}
          </Button2>}
      </Row2>
      {phase === "downloading" && <Progress2 label={d.name + " 插件下载进度"} labelHidden value={u.percent} />}
    </Stack2>;
}
function grants(s, d) {
  const opened = providerIds.filter((id) => d.access[id]?.length);
  const rest = providerIds.filter((id) => !d.access[id]?.length);
  const edit = (agent) => go({ at: "access", id: d.id, agent });
  return <Stack2 gap="xs">
      <Text2 size="sm" weight="semibold">
        开放的模型
      </Text2>
      {opened.length > 0 && <Stack2 gap="none">
          {opened.map((id) => {
    const rule = d.access[id];
    return entry(
      id,
      agentNames[id],
      s.host.running ? () => edit(id) : void 0,
      note(rule === "*" ? "全部" : rule?.length + " 个")
    );
  })}
        </Stack2>}
      {!s.host.running ? note("启动中心后可以调整。") : rest.length > 0 && <Select
    label="开放其他服务"
    labelHidden
    placeholder={opened.length ? "开放其他服务…" : "选择要开放的服务…"}
    value=""
    options={rest.map((value) => ({ value, label: agentNames[value] }))}
    disabled={busy()}
    onChange={(value) => {
      const agent = rest.find((id) => id === value);
      if (agent) edit(agent);
    }}
  />}
    </Stack2>;
}
function limits(s, d) {
  const mode = s.host.usage.settings.mode;
  if (!d.usage || mode !== "smart" && mode !== "fixed") return null;
  const saved = d.usage.limit;
  const form = read3(limit);
  const weight = ["", "低", "普通", "高"][saved.weight];
  const title2 = saved.paused ? "已暂停" : weight + "优先级 · " + (saved.daily ? "每日 " + saved.daily + " 轮" : "不限每日轮数");
  const invalid = !!form && (!/^(0|[1-9]\d{0,4})$/.test(form.daily) || Number(form.daily) > 1e4);
  const next = form ? { ...form.limit, daily: Number(form.daily) } : saved;
  const dirty = JSON.stringify(next) !== JSON.stringify(saved);
  return <Collapsible
    title={"限额 · " + title2}
    open={!!form}
    onChange={(v) => set3(limit, v ? { limit: saved, daily: String(saved.daily) } : null)}
  >
      {form && <Stack2 gap="sm">
          <RadioGroup
    label="优先级"
    orientation="horizontal"
    disabled={busy()}
    options={[
      { label: "低", value: "1" },
      { label: "普通", value: "2" },
      { label: "高", value: "3" }
    ]}
    value={String(form.limit.weight)}
    onChange={(v) => set3(limit, {
      ...form,
      limit: { ...form.limit, weight: v === "3" ? 3 : v === "1" ? 1 : 2 }
    })}
  />
          <Input2
    label="每日上限（轮，0 不限）"
    value={form.daily}
    invalid={invalid}
    maxLength={5}
    disabled={busy()}
    onChange={(daily) => set3(limit, { ...form, daily })}
  />
          {invalid && note("请填 0 至 10000 的整数。", "danger")}
          <Switch
    label="暂停新请求"
    checked={form.limit.paused}
    disabled={busy()}
    onChange={(paused) => set3(limit, { ...form, limit: { ...form.limit, paused } })}
  />
          {dirty && <Row2>
              <Button2
    size="sm"
    variant="solid"
    tone="accent"
    disabled={busy() || invalid}
    onPress={() => act({ type: "setDeviceLimit", id: d.id, limit: next })}
  >
                保存限额
              </Button2>
            </Row2>}
        </Stack2>}
    </Collapsible>;
}
function usage2(s, d) {
  const mode = s.host.usage.settings.mode;
  if (!d.usage || mode === "off") return null;
  const stats = d.usage[read3(period)];
  const listed = stats.models.reduce((n, m) => n + m.turns, 0);
  return <Stack2 gap="xs">
      <Text2 size="sm" weight="semibold">
        用量
      </Text2>
      <RadioGroup
    label="统计周期"
    labelHidden
    orientation="horizontal"
    options={periods}
    value={read3(period)}
    onChange={(v) => {
      const next = periods.find((p) => p.value === v);
      if (next) set3(period, next.value);
    }}
  />
      <Text2 size="sm">
        {(stats.turns ? stats.turns + " 轮 · " + tokens(stats) : "没有使用") + (stats.blocked ? " · 拦截 " + stats.blocked + " 次" : "")}
      </Text2>
      {stats.reported > 0 && stats.reported < stats.turns && note(stats.turns - stats.reported + " 轮没有返回 Token")}
      {stats.models.length > 0 && <Box2 maxHeight={200} scroll="y" gap="xs">
          {stats.models.map((m, i) => <Stack2 key={i} gap="none">
              <Text2 size="xs">
                {[agentNames[m.agent], m.model || "默认模型", m.effort].filter(Boolean).join(" · ")}
              </Text2>
              {note(m.turns + " 轮 · " + tokens(m))}
            </Stack2>)}
          {listed < stats.turns && note("只列出使用最多的 " + stats.models.length + " 项")}
        </Box2>}
      {(mode === "smart" || mode === "fixed") && d.usage.status && note("最近状态 · " + d.usage.status, "warning")}
      {limits(s, d)}
    </Stack2>;
}
function devicePage(s, d) {
  return <Stack2 gap="md">
      <Stack2 gap="xs">
        {back(
    d.name,
    { at: "home" },
    <Badge tone={d.online ? "success" : "neutral"}>{d.online ? "在线" : "离线"}</Badge>
  )}
        {update(s, d)}
      </Stack2>
      {grants(s, d)}
      {usage2(s, d)}
      {guarded(
    "revoke/" + d.id,
    "移除设备",
    "「" + d.name + "」会立即断开，再次使用需要重新配对。",
    { type: "revoke", id: d.id },
    { beside: note("设备编号 " + d.id.slice(0, 8)) }
  )}
    </Stack2>;
}
function recoverLogin(s, agent) {
  const { enabled, error, accounts: accounts2, ids } = poolOf(s, agent);
  if (!enabled || !error && (!accounts2 || accounts2.length > 1 || accounts2.some((a) => ids.includes(a.id))))
    return null;
  return <Stack2 gap="xs">
      {note(error || "中心选用的登录已失效。", "warning")}
      {guarded(
    "default/" + agent,
    "恢复默认登录",
    "所有工作机的 " + agentNames[agent] + " 新会话都会改用中心的默认登录。",
    agent === "codex" ? { type: "setCodexPool", enabled: false, ids: [] } : { type: "setProfilePool", agent, enabled: false, ids: [] }
  )}
    </Stack2>;
}
var pageSize = 10;
function picker(edit, listed) {
  const missing = edit.selected.filter((id) => !listed?.some((m) => m.model === id));
  const query = edit.query.trim().toLowerCase();
  const rows = [
    ...missing.map((model) => ({ model, displayName: listed ? "中心当前没有此模型" : "已开放" })),
    ...listed ?? []
  ].filter((m) => (m.model + " " + m.displayName).toLowerCase().includes(query));
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const index = Math.min(edit.page, pages - 1);
  return <Stack2 gap="xs">
      {(query || (listed?.length ?? 0) > pageSize) && <Input2
    label="搜索模型"
    type="search"
    value={edit.query}
    maxLength={96}
    onChange={(query2) => set3(access, { ...edit, query: query2, page: 0 })}
  />}
      {rows.slice(index * pageSize, (index + 1) * pageSize).map((row) => <Checkbox
    key={row.model}
    label={row.model}
    description={row.displayName !== row.model ? row.displayName : void 0}
    checked={edit.selected.includes(row.model)}
    disabled={busy()}
    onChange={(v) => set3(access, {
      ...edit,
      selected: v ? [...edit.selected, row.model] : edit.selected.filter((id) => id !== row.model)
    })}
  />)}
      {!rows.length && query && note("没有匹配的模型。")}
      {pages > 1 && <Row2 gap="xs">
          <Button2
    size="sm"
    variant="ghost"
    disabled={!index}
    onPress={() => set3(access, { ...edit, page: index - 1 })}
  >
            上一页
          </Button2>
          {note(index + 1 + " / " + pages)}
          <Button2
    size="sm"
    variant="ghost"
    disabled={index + 1 >= pages}
    onPress={() => set3(access, { ...edit, page: index + 1 })}
  >
            下一页
          </Button2>
        </Row2>}
    </Stack2>;
}
function accessPage(s, d, agent) {
  const edit = read3(access) ?? { mode: "off", selected: [], query: "", page: 0 };
  const catalog = s.host.catalog;
  const listed = catalog?.agent === agent ? catalog.models : void 0;
  const pooling = poolAgents.find((id) => id === agent);
  const models = edit.mode === "all" ? "*" : edit.mode === "off" ? [] : edit.selected;
  const previous = d.access[agent];
  const tight = models !== "*" && (previous === "*" || !!previous?.some((id) => !models.includes(id)));
  const changed = models === "*" ? previous !== "*" : previous === "*" || (previous?.length || 0) !== models.length || models.some((id) => !previous?.includes(id));
  const done = { at: "device", id: d.id };
  return <Stack2 gap="sm">
      {back(agentNames[agent], done)}
      {note("对「" + d.name + "」开放。" + needs[agent])}
      {catalog?.agent === agent && catalog.toolMode && note(
    catalog.toolMode === "text" ? "中心预检未通过，使用文本约定。" : catalog.toolMode === "mixed" ? "部分登录支持原生工具，其余使用文本约定。" : "中心已支持原生工具。旧版工作机和首次握手失败的会话使用文本约定。"
  )}
      {pooling && recoverLogin(s, pooling)}
      <RadioGroup
    label="开放范围"
    labelHidden
    value={edit.mode}
    options={[
      { value: "off", label: "关闭" },
      { value: "all", label: "全部模型", description: "包括以后新增的模型" },
      {
        value: "selected",
        label: "指定模型" + (edit.mode === "selected" ? " · 已选 " + edit.selected.length : "")
      }
    ]}
    disabled={busy()}
    onChange={(mode) => {
      if (mode !== "all" && mode !== "selected" && mode !== "off") return;
      set3(access, { ...edit, mode, page: 0, query: "" });
      if (mode === "selected" && !listed) return act({ type: "hostModels", agent });
    }}
  />
      {edit.mode === "selected" && picker(edit, listed)}
      <Row2 justify="between" gap="xs">
        {note(listed ? "中心有 " + listed.length + " 个可用模型" : "可先确认中心的登录可用")}
        <Button2
    size="sm"
    variant="ghost"
    disabled={busy()}
    onPress={() => act({ type: "hostModels", agent })}
  >
          {listed ? "重新读取" : "读取模型"}
        </Button2>
      </Row2>
      {tight && note("收紧后会立即断开这台工作机，正在运行的任务会停止。", "warning")}
      <Button2
    variant="solid"
    tone={tight ? "danger" : "accent"}
    disabled={busy() || !changed || edit.mode === "selected" && !edit.selected.length}
    onPress={async () => {
      if (await act({ type: "setAccess", id: d.id, agent, models })) go(done);
    }}
  >
        保存
      </Button2>
    </Stack2>;
}

import {
  atom as atom3,
  Badge as Badge2,
  Box as Box3,
  Button as Button3,
  Checkbox as Checkbox2,
  CodeView as CodeView2,
  Collapsible as Collapsible2,
  Input as Input3,
  read as read4,
  RelativeTime,
  Row as Row3,
  Select as Select2,
  set as set4,
  Slider,
  Stack as Stack3,
  Switch as Switch2,
  Text as Text3
} from "orca";
var advanced = atom3(false);
var quotaOpen = atom3(false);
var modes = { off: "关闭", observe: "仅统计", smart: "智能限速", fixed: "固定限速" };
function title(text) {
  return <Text3 size="sm" weight="semibold">
      {text}
    </Text3>;
}
function breakable(value) {
  return value.replace(/[^\s-]{17,}/gu, (word) => word.match(/.{1,12}/gu).join("​"));
}
function accountStatus(agent, a) {
  const sessions = a.busy ? a.busy + " 个会话" : "";
  if (a.unavailable) return ["上次读取模型失败", sessions].filter(Boolean).join(" · ");
  if (agent !== "codex") return sessions || "空闲";
  const known = a.session !== void 0 || a.weekly !== void 0;
  const usable = !a.limited && known && a.session !== 0 && a.weekly !== 0;
  const quota = a.limited ? "额度受限" : [
    a.session !== void 0 && "5 小时剩余 " + a.session + "%",
    a.weekly !== void 0 && "周剩余 " + a.weekly + "%"
  ].filter(Boolean).join(" · ") || "额度未知";
  return [quota, !usable && "暂不可用", sessions || usable && "空闲"].filter(Boolean).join(" · ");
}
function accounts(s, agent) {
  const { enabled, ids, accounts: accounts2 = [] } = poolOf(s, agent);
  const codex = agent === "codex";
  const editing = read4(pool);
  const opened = editing?.agent === agent;
  const pending = locked() || installing(s);
  const load = () => act(codex ? { type: "loadCodexAccounts" } : { type: "loadProfiles", agent });
  const save = (enabled2, ids2) => act(codex ? { type: "setCodexPool", enabled: enabled2, ids: ids2 } : { type: "setProfilePool", agent, enabled: enabled2, ids: ids2 });
  const listed = accounts2.map((a) => a.id);
  const selected = opened && editing.ids || (enabled ? ids : codex ? listed : []);
  const chosen = listed.filter((id) => selected.includes(id));
  const missing = ids.filter((id) => !listed.includes(id)).length;
  const tooMany = chosen.length > 32;
  const changed = !enabled || chosen.length !== ids.length || chosen.some((id) => !ids.includes(id));
  const used = ids.filter((id) => listed.includes(id)).length;
  return <Collapsible2
    key={agent}
    title={agentNames[agent] + (enabled ? " · 使用 " + used + " 个登录" : " · 默认登录")}
    open={opened}
    disabled={!opened && pending}
    onChange={(v) => {
      set4(pool, v ? { agent, ids: null } : null);
      if (v) return load();
    }}
  >
      {opened && <Stack3 gap="sm">
          {accounts2.map((a) => <Checkbox2
    key={a.id}
    label={breakable(a.label + (a.plan ? " · " + a.plan : ""))}
    description={accountStatus(agent, a)}
    checked={chosen.includes(a.id)}
    disabled={pending}
    onChange={(v) => set4(pool, { agent, ids: v ? [...chosen, a.id] : chosen.filter((x) => x !== a.id) })}
  />)}
          {enabled && missing > 0 && note(missing + " 个选中的登录已失效，保存后移除。", "warning")}
          {tooMany && note("最多选择 32 个。", "danger")}
          <Row3 wrap gap="xs">
            <Button3
    size="sm"
    variant="solid"
    tone="accent"
    disabled={pending || !chosen.length || tooMany || !changed}
    onPress={() => save(true, chosen)}
  >
              {enabled ? "保存" : "启用分配"}
            </Button3>
            {enabled && <Button3 size="sm" variant="ghost" disabled={pending} onPress={() => save(false, [])}>
                恢复默认登录
              </Button3>}
            <Button3 size="sm" variant="ghost" disabled={pending} onPress={load}>
              重新读取
            </Button3>
          </Row3>
          {agent === "cursor" && <Stack3 gap="xs">
              {note("只勾选可信命令。要增加登录，在原命令旁放一个独立登录的脚本，例如：")}
              <CodeView2 code={"%LOCALAPPDATA%\\cursor-agent\\agent-orca-work.cmd"} wrap maxHeight="sm" />
            </Stack3>}
          {agent === "pi" && <Stack3 gap="xs">
              {note("要增加登录，在中心终端运行下面的命令，再用 /login 登录。")}
              <CodeView2 code="pi --agent-dir ~/.pi/profiles/work" wrap maxHeight="sm" />
            </Stack3>}
        </Stack3>}
    </Collapsible2>;
}
function quotas(groups, settings) {
  const smart = settings.mode === "smart";
  if (!groups.length) return smart && note("使用 Codex 后显示额度和限速原因。");
  const opened = read4(quotaOpen);
  const slowed = smart && groups.some((g) => g.rate < settings.hourly);
  const pct = (n) => Math.round(n * 100) / 100 + "%";
  return <Collapsible2
    title={"Codex 额度" + (slowed ? " · 正在限速" : "")}
    open={opened}
    onChange={(v) => set4(quotaOpen, v)}
  >
      {opened && <Box3 maxHeight={260} scroll="y" gap="sm">
          {groups.map((g, i) => {
    const info = [
      g.short !== void 0 && "5 小时剩 " + pct(g.short),
      g.week !== void 0 && "周剩 " + pct(g.week),
      g.weekend !== void 0 && "周末需求 " + pct(g.weekend)
    ].filter(Boolean);
    return <Stack3 key={i} gap="xs">
                <Row3 justify="between" gap="xs" wrap>
                  <Text3 size="sm" weight="medium">
                    {g.label}
                  </Text3>
                  {smart && <Badge2 tone={g.rate ? "neutral" : "warning"}>
                      {g.rate ? g.rate + " 轮/小时" : "已暂停"}
                    </Badge2>}
                </Row3>
                {info.length > 0 && note(info.join(" · "))}
                {g.target !== void 0 && g.left !== void 0 && note("今日分配 " + pct(g.target) + " · 还可用 " + pct(g.left) + " 周额度")}
                {smart && g.rate < settings.hourly && g.reason && note(g.reason, "warning")}
                {g.at > 0 && note(
      <>
                      更新于 <RelativeTime at={g.at} />
                    </>
    )}
              </Stack3>;
  })}
        </Box3>}
    </Collapsible2>;
}
function metering(s) {
  const { settings, groups, error } = s.host.usage;
  const form = read4(usage);
  const value = form?.settings ?? settings;
  const hourly = form?.hourly ?? String(settings.hourly);
  const smart = value.mode === "smart";
  const active = smart || value.mode === "fixed";
  const pending = locked() || installing(s);
  const invalid = active && (!/^[1-9]\d{0,2}$/.test(hourly) || Number(hourly) > 600);
  const next = {
    ...smart ? value : settings,
    mode: value.mode,
    steps: value.steps,
    hourly: active ? Number(hourly) : settings.hourly
  };
  const dirty = JSON.stringify(settings) !== JSON.stringify(next);
  const patch = (values) => set4(usage, { settings: { ...value, ...values }, hourly });
  const opened = read4(advanced) || invalid;
  return <Stack3 gap="sm">
      {title("用量")}
      {error && note(error, "danger")}
      <Select2
    label="用量模式"
    labelHidden
    value={value.mode}
    disabled={pending}
    options={Object.entries(modes).map(([value2, label]) => ({ value: value2, label }))}
    onChange={(mode) => {
      if (mode === "smart" || mode === "fixed") patch({ mode });
      else if (mode === "off" || mode === "observe")
        set4(usage, { settings: { ...settings, mode }, hourly: String(settings.hourly) });
    }}
  />
      {note(
    smart ? "Codex 随余额调速，其他服务按固定上限。" : value.mode === "fixed" ? "按固定速度分配，可给每台工作机另设日限。" : value.mode === "observe" ? "只统计用量，不限速。" : settings.mode === "off" ? "开启后只在中心记录用量，不保存对话。" : "停止统计，并解除限速和暂停。"
  )}
      {smart && <Slider
    label="本人保留（%）"
    min={0}
    max={40}
    value={value.reserve}
    showValue
    disabled={pending}
    onChange={(reserve) => patch({ reserve })}
  />}
      {active && <Collapsible2 title="限速设置" open={opened} onChange={(v) => set4(advanced, v || invalid)}>
          {opened && <Stack3 gap="sm">
              <Input3
    label="每小时上限（轮）"
    maxLength={3}
    value={hourly}
    invalid={invalid}
    disabled={pending}
    onChange={(v) => set4(usage, { settings: value, hourly: v })}
  />
              {invalid && note("请填 1 至 600 的整数。", "danger")}
              <Slider
    label="Pi 和 Cursor 每轮调用上限"
    min={1}
    max={13}
    value={value.steps}
    showValue
    disabled={pending}
    onChange={(steps) => patch({ steps })}
  />
              {smart && <Switch2
    label="自动学习周末用量"
    checked={value.auto}
    disabled={pending}
    onChange={(auto) => patch({ auto })}
  />}
              {smart && <Slider
    label={value.auto ? "学习前的周末比例（%）" : "周末用量占工作日（%）"}
    min={10}
    max={100}
    value={value.weekend}
    showValue
    disabled={pending}
    onChange={(weekend) => patch({ weekend })}
  />}
            </Stack3>}
        </Collapsible2>}
      {dirty ? <Row3 gap="xs">
          <Button3
    size="sm"
    variant="solid"
    tone="accent"
    disabled={pending || invalid}
    onPress={() => act({ type: "setUsage", settings: next })}
  >
            保存用量设置
          </Button3>
          <Button3 size="sm" variant="ghost" disabled={pending} onPress={() => set4(usage, null)}>
            取消
          </Button3>
        </Row3> : (smart || value.mode === "observe") && quotas(groups, settings)}
    </Stack3>;
}
function settingsPage(s) {
  const available = pooled(s);
  return <Stack3 gap="md">
      {back("中心设置", { at: "home" })}
      <Switch2
    label="自动更新工作机"
    checked={s.host.autoUpdate}
    disabled={busy() || installing(s)}
    onChange={(enabled) => act({ type: "setAutoUpdate", enabled })}
  />
      {available.length > 0 && <Stack3 gap="xs">
          {title("账号分配")}
          {note("有多个登录时，新会话优先选空闲的。")}
          {available.map((agent) => accounts(s, agent))}
        </Stack3>}
      {metering(s)}
      {s.host.running && guarded(
    "stop",
    "停止中心",
    "所有工作机会断开，正在运行的任务会停止。",
    { type: "stopHost" },
    { beside: note("停止后工作机不能使用中心模型"), after: () => go({ at: "home" }) }
  )}
    </Stack3>;
}

var adding = atom4(false);
function requests(s) {
  return s.host.pending.map((p) => <Callout2 key={p.id} title={p.name + " 请求配对"} tone="warning" icon="link">
      <Stack4 gap="xs">
        <Heading>{p.code}</Heading>
        <Text4 size="xs">工作机显示相同号码时再允许。</Text4>
        <Row4 gap="xs">
          <Button4
    size="sm"
    variant="solid"
    tone="accent"
    disabled={busy() || !p.code}
    onPress={async () => {
      if (!await act({ type: "decide", id: p.id, accept: true })) return;
      const known = read5(current)?.host.devices.some((d) => d.id === p.id);
      if (known && read5(view).at === "home") go({ at: "device", id: p.id });
    }}
  >
            号码一致，允许
          </Button4>
          <Button4
    size="sm"
    variant="outline"
    disabled={busy()}
    onPress={() => act({ type: "decide", id: p.id, accept: false })}
  >
            拒绝
          </Button4>
        </Row4>
      </Stack4>
    </Callout2>);
}
function settingsButton() {
  return <IconButton2
    icon="settings"
    label="中心设置"
    size="sm"
    variant="ghost"
    onPress={() => go({ at: "settings" })}
  />;
}
function start(s) {
  const h = s.host;
  const ips = h.addresses;
  const selected = [read5(address), h.address].find((x) => ips.includes(x)) || ips.find((x) => x !== "127.0.0.1") || ips[0] || "";
  const digits = read5(port) ?? String(h.port);
  const valid = /^\d{4,5}$/.test(digits) && Number(digits) >= 1024 && Number(digits) <= 65535;
  const name = localName(s).trim();
  const autoStart = read5(resume) ?? h.autoStart;
  const opened = read5(listening) || !valid || !name;
  return <Stack4 gap="sm">
      <Stack4 gap="xs">
        <Row4 justify="between" gap="xs">
          <Text4 weight="semibold">共享这台电脑的模型</Text4>
          <Row4 gap="none">
            {refreshButton()}
            {settingsButton()}
          </Row4>
        </Row4>
        {note("工作机使用这里登录的模型和额度。只在受信的私网内启动。")}
        {s.runtime.source === "managed" && note("共享 Codex 前，请按插件说明在终端登录专用 CLI。")}
      </Stack4>
      {!selected ? note("没有可用的内网地址。连接局域网或 Tailscale 后刷新。", "warning") : <Collapsible3
    title={"监听 " + selected + ":" + digits}
    open={opened}
    onChange={(v) => set5(listening, v || !valid || !name)}
  >
          {opened && <Stack4 gap="sm">
              {nameInput(s, () => set5(listening, true))}
              <Select3
    label="监听地址"
    value={selected}
    disabled={busy()}
    options={ips.map((ip) => ({
      value: ip,
      label: ip === "127.0.0.1" ? ip + " · 仅本机" : ip
    }))}
    onChange={(v) => set5(address, v)}
  />
              <Input4
    label="端口"
    value={digits}
    maxLength={5}
    invalid={!valid}
    disabled={busy()}
    onChange={(v) => set5(port, v)}
  />
              {!valid && note("端口应在 1024 至 65535 之间。", "danger")}
              <Switch3
    label="随插件自动启动"
    checked={autoStart}
    disabled={busy()}
    onChange={(v) => set5(resume, v)}
  />
            </Stack4>}
        </Collapsible3>}
      <Button4
    variant="solid"
    tone="accent"
    icon="play"
    disabled={s.runtime.status !== "ready" || !valid || !selected || !name || busy()}
    onPress={() => act({ type: "startHost", address: selected, port: Number(digits), name, autoStart })}
  >
        启动中心
      </Button4>
    </Stack4>;
}
function running(s) {
  const h = s.host;
  return <Row4 justify="between" gap="xs">
      <Row4 gap="xs">
        <Badge3 tone="success">运行中</Badge3>
        <Text4 size="xs" muted truncate>
          {h.address + ":" + h.port}
        </Text4>
      </Row4>
      <Row4 gap="none">
        {refreshButton()}
        {settingsButton()}
      </Row4>
    </Row4>;
}
function invite(s) {
  const { invitation: invitation2, expires, pending } = s.host;
  if (!invitation2 || pending.length || read5(revealed) !== invitation2) return null;
  return <Box4 background="muted" padding="sm" gap="xs" radius="sm">
      {note("粘贴到工作机的「连接你的中心」。邀请只能用一次，请勿公开。")}
      <CodeView3 label="一次性邀请" code={invitation2} wrap maxHeight="sm" />
      <Row4 justify="between" gap="xs" wrap>
        <Text4 size="xs" muted>
          <RelativeTime2 at={expires} />
          到期
        </Text4>
        <Row4 gap="xs">
          <Button4 size="sm" variant="ghost" disabled={busy()} onPress={() => act({ type: "invite" })}>
            重新生成
          </Button4>
          <Button4 size="sm" variant="ghost" onPress={() => set5(revealed, "")}>
            收起
          </Button4>
        </Row4>
      </Row4>
    </Box4>;
}
function summary(s, d) {
  const usage3 = s.host.usage.settings.mode === "off" ? void 0 : d.usage;
  const limited = s.host.usage.settings.mode === "smart" || s.host.usage.settings.mode === "fixed";
  const items = [];
  if (s.host.devices.some((other) => other.id !== d.id && other.name === d.name))
    items.push("设备 " + d.id.slice(0, 8));
  if (!providerIds.some((id) => d.access[id]?.length)) items.push("还没有开放模型");
  else if (usage3 && limited && usage3.limit.paused) items.push("已暂停");
  else if (usage3 && limited && usage3.limit.daily && usage3.today.turns >= usage3.limit.daily)
    items.push("已达每日上限");
  else if (usage3)
    items.push(
      usage3.today.turns ? "今日 " + usage3.today.turns + " 轮 · " + tokens(usage3.today) : "今日未使用"
    );
  const update2 = {
    current: "",
    available: d.update?.canUpdate ? "可更新" : "",
    disabled: "",
    newer: "",
    unavailable: "",
    offline: "",
    requesting: "正在更新",
    downloading: "正在更新",
    waiting: "等待更新",
    installing: "正在更新",
    error: "更新失败"
  }[updatePhase(d)];
  if (update2) items.push(update2);
  return items.join(" · ");
}
function devices(s) {
  const { devices: devices2, invitation: invitation2 } = s.host;
  return <Stack4 gap="xs">
      <Row4 justify="between" gap="xs">
        <Text4 size="sm" weight="semibold">
          工作机
        </Text4>
        {s.host.running && <Button4
    size="sm"
    icon="add"
    variant="ghost"
    disabled={locked() || read5(adding)}
    onPress={async () => {
      if (invitation2) return set5(revealed, invitation2);
      set5(adding, true);
      await act({ type: "invite" });
      set5(adding, false);
    }}
  >
            添加
          </Button4>}
      </Row4>
      {invite(s)}
      {!devices2.length && !read5(revealed) && note(s.host.running ? "点「添加」生成邀请，粘贴到另一台电脑。" : "启动中心后可以添加。")}
      {devices2.length > 0 && <Stack4 gap="none">
          {devices2.map(
    (d) => entry(
      d.id,
      d.name,
      () => go({ at: "device", id: d.id }),
      <Badge3 tone={d.online ? "success" : "neutral"}>{d.online ? "在线" : "离线"}</Badge3>,
      summary(s, d)
    )
  )}
        </Stack4>}
    </Stack4>;
}
function content(s) {
  const at = read5(view);
  if (at.at === "settings") return settingsPage(s);
  const device = at.at === "home" ? void 0 : s.host.devices.find((d) => d.id === at.id);
  if (device && at.at === "device") return devicePage(s, device);
  if (device && at.at === "access") return accessPage(s, device, at.agent);
  return <Stack4 gap="md">
      {s.host.running ? running(s) : start(s)}
      {(s.host.running || s.host.devices.length > 0) && devices(s)}
    </Stack4>;
}
function center(s) {
  return <Stack4 gap="md">
      {requests(s)}
      {content(s)}
    </Stack4>;
}

import {
  atom as atom5,
  Badge as Badge4,
  Button as Button5,
  Callout as Callout3,
  Collapsible as Collapsible4,
  Heading as Heading2,
  Input as Input5,
  Progress as Progress3,
  read as read6,
  Row as Row5,
  Separator,
  set as set6,
  Spinner as Spinner2,
  Stack as Stack5,
  Switch as Switch4,
  Text as Text5
} from "orca";
var more = atom5(false);
function pair(s) {
  const text = read6(invitation).trim();
  const name = localName(s).trim();
  const ready2 = s.runtime.status === "ready" && !!text && !!name && !busy();
  const submit = () => ready2 && act({ type: "pair", invitation: text, name });
  return <Stack5 gap="sm">
      <Stack5 gap="xs">
        <Text5 weight="semibold">连接你的中心</Text5>
        {note("在中心的「工作机」旁点「添加」，把邀请粘贴到这里。")}
      </Stack5>
      <Input5
    type="password"
    maxLength={1024}
    label="一次性邀请"
    value={read6(invitation)}
    onChange={(v) => set6(invitation, v)}
    onSubmit={submit}
    disabled={busy()}
  />
      {nameInput(s)}
      <Button5 icon="link" variant="solid" tone="accent" disabled={!ready2} onPress={submit}>
        连接
      </Button5>
    </Stack5>;
}
function status(s) {
  switch (s.client.status) {
    case "pending":
      return ["待确认", "warning"];
    case "connecting":
      return ["连接中", "neutral"];
    case "online":
      break;
    default:
      return ["已断开", "neutral"];
  }
  if (s.nativeCommands?.pi === "changed") return ["未接入", "warning"];
  if (s.sessions.length) return ["使用中", "success"];
  if (s.client.configuring || !s.client.agents) return ["同步中", "neutral"];
  return s.native.status === "armed" ? ["已就绪", "success"] : ["未接入", "warning"];
}
function header(s) {
  const [label, tone] = status(s);
  return <Row5 justify="between" gap="xs">
      <Row5 gap="xs">
        <Text5 weight="semibold" truncate>
          {s.client.host || "中心"}
        </Text5>
        <Badge4 tone={tone}>{label}</Badge4>
      </Row5>
      {refreshButton()}
    </Row5>;
}
function connecting(s) {
  const pending = s.client.status === "pending";
  return <Stack5 gap="sm">
      {pending ? <Stack5 gap="xs">
          <Heading2>{s.client.code}</Heading2>
          {note("中心显示相同号码时，在中心点「允许」。")}
        </Stack5> : <Spinner2 label="正在连接中心" />}
      <Row5>
        <Button5
    size="sm"
    variant="outline"
    disabled={busy()}
    onPress={() => act({ type: "disconnect" })}
  >
          取消连接
        </Button5>
      </Row5>
    </Stack5>;
}
function commands(s) {
  const changed = ["pi", "codex", "cursor", "antigravity"].filter(
    (id) => s.nativeCommands?.[id] === "changed"
  );
  return changed.map((target) => {
    const takeover = target === "pi" && s.client.status === "online";
    return <Callout3 key={target} tone="warning" title={agentNames[target] + " 的启动命令被手动改过"}>
        <Stack5 gap="xs">
          <Text5 size="xs">
            {takeover ? "Pi Chat 正在使用本机账号，不经过中心。" : "没有自动还原，以免覆盖你的修改。"}
          </Text5>
          <Row5>
            <Button5
      size="sm"
      variant="outline"
      disabled={locked() || installing(s)}
      onPress={() => act({ type: "keepCommand", target })}
    >
              {takeover ? "重新接入中心" : "保留现值"}
            </Button5>
          </Row5>
        </Stack5>
      </Callout3>;
  });
}
function permission(s) {
  const { grantId, fullAccess, path } = s.native;
  if (!grantId) return null;
  const key = "full/" + grantId;
  const project = "「" + s.workspace?.name + "」";
  const here = s.client.status === "online" && s.workspace?.path === path && !installing(s);
  const change = (full) => act({ type: "setFullAccess", grantId, fullAccess: full });
  return <Stack5 gap="xs">
      <Switch4
    label="完全访问"
    checked={fullAccess}
    disabled={!here || (fullAccess ? locked() : busy())}
    onChange={(full) => {
      if (full === fullAccess) return;
      if (!full) return change(false);
      set6(confirm, key);
    }}
  />
      {confirming(
    key,
    "开启完全访问",
    "在" + project + "中，全部中心模型可以用你的身份执行命令、改动项目外的文件和联网，不再询问。" + (s.sessions.some((session2) => session2.path === path) ? "这个项目里正在运行的任务会停止，需要重新发送。" : ""),
    () => change(true)
  ) ?? note(
    fullAccess ? "仅限" + project + "。命令和文件修改不再询问。" : project + "执行命令和修改文件前先问你。",
    fullAccess ? "warning" : void 0
  )}
    </Stack5>;
}
function activity({ id, agent, model, label, effort, project, ...session2 }) {
  const { status: status2, approval: approval2, waitSeconds, fullAccess } = session2;
  const running2 = status2 === "busy";
  return <Stack5 key={id} gap="xs">
      <Text5 size="sm" weight="medium">
        {[agentNames[agent], label || model, effort].filter(Boolean).join(" · ")}
      </Text5>
      {note(project + (fullAccess ? " · 完全访问" : ""))}
      {(running2 || status2 === "starting") && <Row5 justify="between" gap="xs">
          {approval2 ? <Text5 size="sm" tone="warning">
              等你确认
            </Text5> : <Spinner2
    label={!running2 ? "正在接入" : waitSeconds ? "排队中 · " + waitSeconds + " 秒" : "正在处理"}
  />}
          {running2 && <Button5
    icon="stop"
    variant="outline"
    size="sm"
    disabled={locked()}
    onPress={() => act({ type: "cancel", id })}
  >
              {waitSeconds && !approval2 ? "取消排队" : "停止"}
            </Button5>}
        </Row5>}
    </Stack5>;
}
function ready(s) {
  const available = s.native.providers ?? [];
  const missing = s.client.agents?.filter((id) => !available.includes(id)) ?? [];
  const names = (ids) => ids.map((id) => agentNames[id]).join("、");
  return <Stack5 gap="xs">
      <Text5 size="sm">新建 Pi Chat，选择带 🔗 的模型。</Text5>
      {note(names(available))}
      {missing.length > 0 && note(names(missing) + " 暂不可用，请检查中心的登录。", "warning")}
    </Stack5>;
}
function session(s) {
  if (s.nativeCommands?.pi === "changed") return null;
  if (!s.client.agents) return <Spinner2 label="正在读取设备权限" />;
  if (!s.client.agents.length) return note("中心还没有为这台电脑开放模型，请在中心的设备页里选择。");
  if (s.native.status === "armed") return ready(s);
  return s.client.configuring ? <Spinner2 label="正在同步中心模型" /> : note("中心模型暂不可用，会自动重试。");
}
function updating(s) {
  const u = s.updates;
  if (u.status === "idle" || s.client.status !== "online") return null;
  if (u.status === "downloading")
    return <Progress3 label={"正在下载插件 " + u.offered} value={u.percent} />;
  if (u.status === "installing") return <Spinner2 label="正在更新插件" />;
  if (u.status === "ready") return note("插件 " + u.offered + " 会在空闲时安装。");
  return note("插件更新失败。" + (u.message || "请在中心重试。"), "warning");
}
function options(s) {
  const online = s.client.status === "online";
  const opened = read6(more);
  return <Collapsible4 title="更多" open={opened} onChange={(v) => set6(more, v)}>
      {opened && <Stack5 gap="xs">
          {!!s.client.chats && <Stack5 gap="xs">
              {note("保存了 " + s.client.chats + " 份聊天记录，可在 Pi 的历史会话里继续。")}
              {guarded(
    "clearHistory",
    "清除聊天记录",
    "删除这台电脑上的聊天记录，以及中心为它保存的 Codex 会话。清除后不能恢复。",
    { type: "clearHistory" }
  )}
            </Stack5>}
          {note("断开或停用插件后，Pi 恢复本机设置。")}
          {guarded(
    "forget",
    "移除中心",
    s.client.chats ? "再次使用需要重新配对。聊天记录仍留在这台电脑上，不需要的话请先清除。" : "再次使用需要重新配对。",
    { type: "forget" },
    {
      beside: online && <Button5
        size="sm"
        variant="outline"
        disabled={busy()}
        onPress={() => act({ type: "disconnect" })}
      >
                  断开连接
                </Button5>
    }
  )}
          {note(s.name)}
        </Stack5>}
    </Collapsible4>;
}
function work(s) {
  const { status: link, saved } = s.client;
  if (!saved && (link === "idle" || link === "offline"))
    return <Stack5 gap="sm">
        {commands(s)}
        {pair(s)}
      </Stack5>;
  const online = link === "online";
  return <Stack5 gap="sm">
      {header(s)}
      {(link === "pending" || link === "connecting") && connecting(s)}
      {(link === "offline" || link === "idle") && <Button5
    icon="link"
    variant="solid"
    tone="accent"
    disabled={s.runtime.status !== "ready" || busy()}
    onPress={() => act({ type: "reconnect" })}
  >
          重新连接
        </Button5>}
      {commands(s)}
      {online && s.sessions.map(activity)}
      {online && s.sessions.length > 0 && <Separator />}
      {online && session(s)}
      {online && s.nativeCommands?.pi !== "changed" && permission(s)}
      {updating(s)}
      {saved && (online || link === "offline") && <Stack5 gap="xs">
          <Separator />
          {options(s)}
        </Stack5>}
    </Stack5>;
}

function setup(ctx) {
  ctx.subscriptions.push(plugin2.on("bridge.changed", receive));
  void plugin2.request("bridge.state").then((s) => {
    if (ctx.signal.aborted) return;
    receive(s);
    if (read7(page) === "center") return discover(ctx);
  }).catch((error) => {
    if (!ctx.signal.aborted) report(error);
  });
}
function Panel() {
  const s = read7(current);
  const at = read7(page);
  const error = read7(failure) || s?.error;
  const shown = !!error && !(s?.runtime.status === "error" && error === s.runtime.message);
  return <Stack6 gap="sm">
      {s?.updates.current ? <Row6 justify="end">{note("本机插件 v" + s.updates.current)}</Row6> : null}
      {s && approvals(s)}
      {shown && <Callout4 tone="danger" icon="error">
          <Stack6 gap="xs">
            <Text6 size="sm">{error.slice(0, 2e3)}</Text6>
            {s && <Row6>
                <Button6
    variant="ghost"
    size="sm"
    disabled={busy()}
    onPress={() => act({ type: "clearError" })}
  >
                  知道了
                </Button6>
              </Row6>}
          </Stack6>
        </Callout4>}
      {s && preparation(s)}
      {!s ? !error && <Spinner3 label="读取设备状态" /> : <Tabs label="使用方式" value={at} onChange={(v) => open(v === "center" ? "center" : "work")}>
          <Tab value="work" label="工作机">
            {at === "work" && work(s)}
          </Tab>
          <Tab
    value="center"
    label={"中心" + (s.host.pending.length ? " · " + s.host.pending.length : "")}
  >
            {at === "center" && center(s)}
          </Tab>
        </Tabs>}
    </Stack6>;
}
export {
  Panel as default,
  setup
};
