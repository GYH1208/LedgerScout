// A named payment needs the same actor in the same role. A matching name
// elsewhere in a quote (especially the counterparty) is not sufficient.
export const paymentPartyWarning = '原文无法确认这笔付款，请核对付款方、收款方和费用项目。';

const period = /同一?季度?|(?:\d{4}年)?(?:第?[一二三四1-4]季度?|Q[1-4])|[本上下当次](?:季度?|月|年|期)/gi;
const clauseBreak = /[，,。；;！？\n]|但(?:是)?|然而|(?<=开票)而(?!非)/;
const introduction =
  /^(?:(?:我预计|我怀疑|我认为)?(?:该|本)?(?:原文|原句|句|账单|记录|回单|回执|结算清单|本地核算会?|与?采购系统(?:导出)?|(?:反向)?工单)[只仅]?(?:显示|支持|说明|记录|记载|载明|确认|表明|提供|证明|所称|所记的|称)|我预计|我怀疑|我认为|先查|核对|核实|仅?说明|当轮只有|现有材料仅见|确认|已确认|由)/;
const roleLabel = /^(?:(?:银行)?回单)?(付款|支付|收款)[人方](?:是|为|:)(.+)$/;
const negative = /未(?!来)|没有|不曾|否认|并非/;
const anonymous = /[甲乙丙丁戊己庚辛壬癸](?:团队|公司|客户|医院|工厂|门店|仓库|方|社)/g;
const organization =
  /^[\p{Script=Han}A-Za-z]{1,32}?(?:(?:股份有限|有限责任|有限)?公司|科技|集团|医院|银行|学校|大学|学院|团队|工厂|门店|仓库|工作室|研究院|事务所|先生|女士|教育|物流)(?=[的本上下当第已尚未实在按会仍将向给为从合账席就被,:]|作为|截至|原价|确认|可能|$)/u;
const generic =
  /^(?:[该此本原同每各]|同一|同批|同一批|一位|部分|另一|另一位|所有|相关|已有|首批)*(?:客户|用户|买方|采购方|团队|公司|门店|医院|仓库|工厂|集团|服务商|平台|项目|合同|账单|款项|费用|服务费|付款人|付款方|收款方)$/;
const schoolRole = /^(?:实际使用|终端)?学校$/;
export const amountChange = /(?:实付|实际付款|实际支付).{0,10}(?:增加|增长|上升|减少|下降|高于|低于)/;

// “A 向 B 的 X 实付” and “B 来自 A 的 X 收入” name the same transfer.
// The latter describes the subject of a forecast, not proof of recognized revenue.
function namedCharge(part: string) {
  const match = /^(?:已有|已见)?(.{2,32}?)(向|来自)(.{2,32}?)的(.{1,24}?)(实付|实际付款|收入)/u.exec(
    part.replace(introduction, '')
  );
  if (!match) return;
  const [, left, direction, right, project, kind] = match;
  if (/支付|实付|收取|收到|付款/.test(right!)) return;
  const incoming = direction === '来自';
  if (incoming !== (kind === '收入')) return;
  return {
    incoming,
    payer: actor(incoming ? right! : left!, true),
    payee: actor(incoming ? left! : right!, true),
    item: project!.replace(/费用?$/, '') + '费',
  };
}

const feeFirst = /^([\p{Script=Han}A-Za-z]{1,24}费)(?:已有|已经有|存在|有)(?:实际)?(?:付款|支付|实付)/u;
const renewalFor = /^(.+?)就([\p{Script=Han}A-Za-z]{1,20})按(?:原价|同价)(?:实际)?(?:付款|支付|实付)续费/u;

export function charge(part: string) {
  // Keep explicit project names intact, including a fee inside a forecast.
  return (
    namedCharge(part)?.item ??
    feeFirst.exec(part)?.[1] ??
    renewalFor.exec(part)?.[2]?.concat('续费') ??
    /续费([\p{Script=Han}A-Za-z]{1,20})并(?:实际)?(?:实付|支付)服务费/u.exec(part)?.[1]?.concat('服务费') ??
    /(?:支付|实付|收取)([\p{Script=Han}A-Za-z]{0,20}?(?:押金|保证金))/u.exec(part)?.[1] ??
    /(?:支付|实付|付清|已付|收取|实收)(?:了|的)?([\p{Script=Han}A-Za-z0-9]{1,24}?费)(?:用)?(?=$|[，,。；;共会且将仍给\d]|合计|最?值得)/u.exec(part)?.[1] ??
    /(?:是|为)(.{1,24}?费)的(?:直接)?(?:付款|支付|收款)[人方]/.exec(part)?.[1]
  );
}

export function settlementTerms(part: string, forecast = false) {
  const item = charge(part);
  const fees = part.match(/(?:推理|审核|算力|运维|接管|安装|服务)(?:费用?|成本|支出)/g) ?? [];
  // A later 比上期 describes the comparison, not a second dated receipt.
  const dated = amountChange.test(part) ? part.split(/实付|实际付款|实际支付/)[0]! : part;
  const periods = forecast ? [] : (dated.match(period) ?? []);
  if (!item && !fees.length && !periods.length) return;
  return (line: string) => {
    const source = charge(line);
    if (item && (source ? item !== source : !line.includes(item))) {
      // “实付 X 续费” can describe “续费并支付 X 服务费” on the same bill.
      if (
        !item.endsWith('续费') || !/续费并(?:实际)?(?:支付|实付)/.test(line) ||
        (/(?:原价|同价)/.test(part) && !/(?:原价|同价)续费/.test(line)) ||
        source !== item.slice(0, -2) + '服务费'
      ) return false;
    }
    if (!fees.every((fee) => line.includes(fee))) return false;
    // “同一季度” is relative. It must never turn into the first quarter.
    return periods.every((tag) => {
      if (/^同一?季/.test(tag)) return /同一?季|第?[一二三四1-4]季度?|Q[1-4]/i.test(line);
      if (/^(?:本|当)季度?$/.test(tag) && /同一?季|第?[一二三四1-4]季度?|Q[1-4]/i.test(line)) return true;
      if (/^[本当]期$/.test(tag) && /第?[一二三四1-4]季度?|Q[1-4]/i.test(line)) return true;
      return line.replace(/同一?季度?/g, '').includes(tag);
    });
  };
}

export function lookupOnly(part: string) {
  if (/^(?:不能|并不|不足以)(?:说明|证明|表明)/.test(part)) return true;
  return /^(?:先查|查|暂缓|待查|补查|需查|需待|核实|核对|缺)/.test(part) && !/已(?:经)?(?:向|支付|付款|实付|付费|收取)/.test(part);
}

function leadingName(text: string) {
  const prefix = text
    .replace(introduction, '')
    .replace(/^(?:[本当](?:季度?|月|年|期)有|截至[季月年]末|未承诺续[购约]且)/, '')
    .replace(period, '')
    .replace(roleLabel, '$2')
    .replace(/^(?:合同|合约)(?:与|和|及)?席位(?:条件)?不变时/, '')
    .replace(/^(?:同一?(?:合同|合约|席位|口径)(?:和|及|、)?)+下/, '');
  if (generic.test(prefix)) return;
  const name = organization.exec(prefix)?.[0];
  if (name && !generic.test(name) && !name.endsWith('的银行')) return name;
}

// For a direct payment predicate the entire actor position can also be a
// personal name or an organization with no recognized suffix. Never extract
// a shorter name from the end of the actor.
function actor(text: string, explicit = false) {
  const name = text
    .replace(/^(?:[本当](?:季度?|月|年|期)有|截至[季月年]末|未承诺续[购约]且)/, '')
    .replace(/在(?=[本上下当次](?:季度?|月|年|期))/g, '')
    .replace(period, '')
    .replace(introduction, '')
    .replace(
      /(?:已经|尚未|没有|实际|确认|完成|发生|单独|另行|额外|新增|继续|直接|重新|再次|存在|季度|已|未|仍|会|将|有)+$/,
      ''
    )
    .replace(/(?:已)?(?:按)?(?:原价|同价)?续[费约签]并$/, '')
    .replace(/可能(?:按.{1,12})?(?:延后|延期|推迟)$/, '');
  if (generic.test(name.replace(/的$/, ''))) return;
  if (schoolRole.test(name) && /已|未|没有|可能/.test(text)) return name;
  if (/^(?:有?一笔|提示可能无)$/.test(name)) return;
  if (/^(?:使|令|导致|致使)?(?:单季|月度|季度|年度)$/.test(name)) return;
  const org = leadingName(name);
  if (org) return org;
  if (!explicit && !/(?:已经|尚未|没有|实际|已|未)$/.test(text)) return;
  if (/凭据|记录|合同|费用|服务费|证据|已有|待查|先查|只有|账单|记载|另有|列示|席位|采购系统|^(?:削弱|当前)$/.test(name)) return;
  return /^[\p{Script=Han}A-Za-z·&-]{2,32}$/u.test(name) ? name : undefined;
}

type Transfer = { payer?: string; payee?: string; label?: boolean; denied?: boolean };

function transfer(part: string): Transfer | undefined {
  const named = namedCharge(part);
  if (named)
    return { payer: named.payer, payee: named.payee, label: named.incoming, denied: negative.test(part) };
  if (feeFirst.test(part)) return { denied: false };
  const renewal = renewalFor.exec(part);
  if (renewal) return { payer: actor(renewal[1]!, true), denied: negative.test(renewal[1]!) };
  const plain = part.replace(period, '');
  if (/^商户(?:最终)?入账(?:金额)?为零$/.test(plain)) return { payee: '商户', denied: true };
  const first = roleLabel.exec(plain);
  const last = /^(.+?)(?:是|为)(?:.{1,24}?费的)?(?:直接)?(付款|支付|收款)[人方]$/.exec(plain);
  if (first || last) {
    const name = actor((first?.[2] ?? last?.[1])!, true);
    return (first?.[1] ?? last?.[2]) === '收款'
      ? { label: true, payee: name }
      : { label: true, payer: name };
  }
  const verb = /实付|支付|付款(?!流程)|付费(?!路径|意愿|留存|判断)|实收|收款|收到(?!了?(?:开票|发票))|收取|(?<=已|未|实际)付(?:清|了)?/.exec(part);
  if (!verb) return;
  const before = part.slice(0, verb.index)
    .replace(introduction, '')
    .replace(/^(?:终端|实际)?使用(尚?未|已)转化为(.+)$/, '$2$1')
    .replace(/对(.{2,32})的已开票款项(?=仍?未$)/, '向$1');
  const after = part.slice(verb.index + verb[0].length);
  // Negation following the verb may modify an increase or a later refund,
  // not the payment. For a collection, the giver follows 向 or 从.
  const denied = negative.test(before);
  if (/实收|收款|收到|收取/.test(verb[0])) {
    const [receiver, sender] = before.split(/[从向]/);
    // The noun “实付款” after 收到的是 describes the receipt. Neither the
    // product name before it nor the final two characters name a sender.
    const origin = after.replace(/^(?:了|的实付款来自|仅?来自|仅?为)/, '');
    const principal = origin.replace(/^(?:渠道)?经销商(?=.{2,32}(?:教育|科技|公司|学校|集团))/, '');
    const from = sender ?? /^(.+?)(?:实付|支付|(?<!实)付款)(?!款)的?/.exec(principal)?.[1] ??
      leadingName(principal.split('的')[0]!) ?? /^(?:渠道)?经销商(?=渠道预购|$)/.exec(principal)?.[0];
    return { denied, payee: actor(receiver!.replace(/最终(?=[尚未已])/, ''), !!from), payer: from && actor(from, true) };
  }
  const [sender, receiver] = before.split(/[向给]/);
  const target = receiver ?? after.split('给')[1];
  const explicit = !!receiver || before.includes('由') || /^已确认/.test(after) || /^(?!因|由于)\p{Script=Han}{1,12}费/u.test(after);
  // In “A 委托 B 向 C 支付” the remitter is B. A can be the user of the
  // service without ever having paid C directly.
  const remitter = sender!
    .split(/由|委托/)
    .at(-1)!
    .replace(/代为$/, '');
  const [agent, user] = remitter.split(/[代替]/);
  const onBehalf = user && leadingName(user) && leadingName(agent!);
  return {
    denied,
    payer: onBehalf || actor(remitter, explicit),
    payee: target && actor(target, true),
  };
}

// Keep the invoice, actual user and unpaid balance together. A second
// invoice makes the unqualified “学校” or “开票方” ambiguous.
function unpaidInvoice(quotes: string[]) {
  const invoices = [...new Set(quotes.filter((q) => /开票|开具发票/.test(q)))];
  if (invoices.length !== 1) return;
  const record = /^([\p{Script=Han}A-Za-z]{1,32}学校)是[^，,。]{0,32}实际使用方[，,]([\p{Script=Han}A-Za-z]{2,32})已向\1(?:开票|开具发票)[，,]\1截至季末仍未向\2付款[。.]?$/u.exec(invoices[0]!);
  if (!record || /是否|不是|并非|可能|未确认/.test(invoices[0]!)) return;
  const school = record[1]!, issuer = record[2]!;
  if (school === issuer || schoolRole.test(school) || leadingName(issuer) !== issuer) return;
  return { school, issuer };
}

// An end-user invoice and an upstream receipt can describe the same
// channel, but never the same transfer. Require an explicit reseller,
// a settled prepayment and confirmation by its named recipient.
function channelPayment(quotes: string[], invoice = unpaidInvoice(quotes)) {
  if (!invoice) return;
  const receipts = [...new Set(quotes.filter((q) => q.startsWith(invoice.issuer + '作为经销商')))];
  if (receipts.length !== 1) return;
  const receipt = receipts[0]!;
  const [paid, confirmation] = settlementClauses(receipt);
  const supplier = paid?.source?.payee;
  if (
    !paid || !supplier || paid.pending || paid.source?.denied || paid.source?.payer !== invoice.issuer ||
    /预计|假设|如果|可能|是否/.test(paid.line) || confirmation?.line !== supplier + '确认到账'
  ) return;
  const project = /(?:实际支付|实付)(.{2,24}?)的?渠道预购款$/.exec(paid.line)?.[1];
  if (!project || !/本季/.test(paid.line)) return;
  const service = project.replace(/工具$/, '');
  if (service && quotes.some((q) => q.startsWith(invoice.school + '是') && q.includes(service)))
    return { ...invoice, supplier, project, service };
}

const directRenewal = /^(.{1,32}学校)(?:近期|下季|下期)不会直接向服务商续费付款$/;

function channelAliases(
  channel: NonNullable<ReturnType<typeof channelPayment>>, parts: string[], names: Set<string>
) {
  const issuer = channel.issuer.replace(/(?:教育|科技|公司)$/, '');
  const school = channel.school.slice(0, -2);
  const unique = (short: string) =>
    short.length >= 2 && [...names].filter((n) => n.startsWith(short)).length === 1;
  if (
    unique(issuer) && unique(school) && parts.includes(issuer + '实付已确认') &&
    parts.some((p) => p.startsWith(school + '未付款'))
  ) return new Map([[issuer, channel.issuer], [school, channel.school]]);
}

export function normalizeInvoiceClaim(text: string, quotes: string[]) {
  // An invoice names its issuer, but does not establish a distribution
  // agreement or delivery of the invoice. Keep only the documented acts.
  const claim = /^(?:实际使用|终端)?学校(?:作为(?:实际)?使用方)?虽?已(?:经)?收到(?:开票|发票)[，,]但(?:截至)?季末仍未向经销商付款(?=[，,。；;]|$)/;
  if (quotes.length !== 1 || !claim.test(text)) return text;
  const record = unpaidInvoice(quotes);
  if (!record) return text;
  const { school, issuer } = record;
  return text.replace(claim, school + '是实际使用方，' + issuer + '已向' + school + '开票，但截至季末' + school + '仍未向' + issuer + '付款');
}

// Restore a shortened fee name only on a uniquely identified re-payment.
// Ordinary charge comparisons still require the exact item, and the
// expanded text is checked against the source again by premiseIssue.
export function rebilledCharge(text: string, quotes: string[]) {
  const line = text.split(clauseBreak)[0]!;
  const item = charge(line);
  if (!item || item.length < 3 || !/重新实际支付/.test(line)) return text;
  const claim = transfer(line);
  if (!claim?.payer || !claim.payee) return text;
  const charges = quotes.flatMap((q) => q.split(clauseBreak)).filter((s) => charge(s));
  if (charges.length !== 1) return text;
  const source = charges[0]!;
  const fee = charge(source)!;
  const paid = transfer(source);
  if (
    !/更正|重开/.test(source) ||
    !/重新实际支付/.test(source) ||
    !fee.endsWith(item) ||
    paid?.payer !== claim.payer ||
    paid.payee !== claim.payee
  )
    return text;
  return text.replace('重新实际支付' + item, '重新实际支付' + fee);
}

// A second payment in the opposite direction for a different service does
// not by itself challenge renewal of the first one. Keep ambiguous links,
// price offsets, refunds and costs in the challenge list for review.
export function separateReverseCharge(target: string, receipt: string, other: string[]) {
  const fee = charge(receipt);
  const direct = transfer(receipt);
  if (
    !fee ||
    !target.includes(fee) ||
    !direct?.payer ||
    !direct.payee ||
    direct.denied ||
    !/续|再次|下期/.test(target) ||
    /成本|利润|支出|抵扣|净额|覆盖/.test(target)
  )
    return false;
  const [line, note] = other;
  if (!line || line.includes(fee) || /[，,；;]|退[费款回]|冲销|抵扣|补偿|撤销|更正|折扣|终止/.test(line))
    return false;
  const reverse = transfer(line);
  const item = charge(line);
  if (!item || reverse?.denied || reverse?.payer !== direct.payee || reverse.payee !== direct.payer)
    return false;
  if (!note) return true;
  const project = item.replace(/费$/, '');
  return (
    !!project &&
    note.startsWith(project) &&
    /^费?(?:仅|只)(?:发生|支付|收取)?一次[。.]?$/.test(note.slice(project.length))
  );
}

// A role may omit the legal suffixes of both names. Allow that only for
// one exact quoted charge and direction with no competing full names.
function pairedShortNames(claim: Transfer, source: Transfer, names: Set<string>) {
  function unique(short?: string, full?: string) {
    return !!(
      short &&
      short.length >= 2 &&
      full?.startsWith(short) &&
      /^(?:科技|集团|公司|有限公司|股份有限公司|医院)$/.test(full.slice(short.length)) &&
      [...names].filter((name) => name.startsWith(short)).length === 1
    );
  }
  return unique(claim.payer, source.payer) && unique(claim.payee, source.payee);
}

export function changedPaymentTarget(claim: string, checks: string[], quotes: string[] = []) {
  const names = new Set(parties(claim));
  const movements = claim.split(clauseBreak).map((part) => ({ ...transfer(part), item: charge(part) }));
  const invoice = unpaidInvoice(quotes);
  const channel = channelPayment(quotes, invoice);
  const direct = channel && paymentClauses(claim).some((part) => directRenewal.exec(part)?.[1] === channel.school);
  if (direct) names.add(channel.school).add(channel.supplier);
  for (const movement of movements) {
    // A denied direct payment by the end user may omit the counterparty.
    // Bind it only to a quoted unpaid invoice whose issuer is also in the claim.
    if (
      invoice && movement.denied && !movement.payee && movement.payer &&
      (schoolRole.test(movement.payer) || movement.payer === invoice.school) &&
      claim.includes(invoice.issuer)
    ) {
      movement.payer = invoice.school;
      movement.payee = invoice.issuer;
    }
    const { payer, payee } = movement;
    if (payer && payee) names.add(payer).add(payee);
  }
  if (!names.size) return false;
  return checks.some((field) => {
    if (direct) {
      const target = /^(.{1,32}?学校).{0,16}?[对向](.{2,32}?)的(.{0,24}?)续费(?:实付|到账)/.exec(field);
      if (target) return target[1] !== channel.school || target[2] !== channel.supplier ||
        (!!target[3] && target[3] !== channel.project && target[3] !== channel.service);
    }
    const mentioned = parties(field);
    if (mentioned.some((p) => !names.has(p))) return true;
    const check = transfer(field);
    if (!check || (!check.payer && !check.payee)) return false;
    if (!mentioned.length && !(check.payer && check.payee)) return false;
    const project = charge(field);
    return !movements.some(
      ({ payer, payee, item }) =>
        (!check.payer || payer === check.payer) &&
        (!check.payee || payee === check.payee) &&
        (!project || !item || project === item)
    );
  });
}

export function parties(text: string) {
  const names = new Set(text.match(anonymous) ?? []);
  for (const part of text.split(clauseBreak)) {
    const name = leadingName(part);
    if (name && !schoolRole.test(name)) names.add(name);
  }
  return [...names];
}

// An introductory role can identify the payer before a comma. Keep it
// only for an immediately following predicate with no new subject.
function paymentClauses(text: string) {
  return text
    .normalize('NFKC')
    .replace(
      /作为(?:经销商|代理商|渠道商|服务商|(?:实际)?使用方),(?=(?:[本上下当](?:季度?|月|年|期)|截至[季月年]末)?(?:已|已经|仍未|未|尚未|实际)?(?:向|从|付款|支付|实付|收款|收到))/g,
      ''
    )
    .replace(
      /((?:合同|合约)(?:席位数?)?(?:不变|固定)),(?=(?:\d{4}年?)?(?:第?[一二三四1-4]季|Q[1-4]))/gi,
      '$1'
    )
    .split(clauseBreak);
}

// Authorization is not settlement. Bind a delegated payment to its own
// sentence's bank receipt; a receipt from another case cannot complete it.
function settlementClauses(fact: string) {
  const lines = paymentClauses(fact);
  const remitters = lines
    .filter((line) => /^(?:银行)?回单(?:付款|支付)[人方]/.test(line))
    .map((line) => transfer(line)?.payer);
  return lines.map((line) => {
    const source = transfer(line);
    const delegated = /委托.+向.+(?:支付|实付|付款)/.test(line);
    const pending =
      /(?:将会?|计划|拟)(?:向.{1,32})?(?:支付|实付|付款)/.test(line) ||
      (delegated &&
        (remitters.length
          ? !source?.payer || remitters.some((p) => p !== source.payer)
          : !/实际(?:支付|付款)|实付|已到账/.test(line)));
    return { line, source, pending };
  });
}

export function instructionsOnly(quotes: string[]) {
  if (!quotes.some((q) => /委托|将|计划|拟/.test(q))) return false;
  const candidates = quotes.flatMap((q) => q.split(/[。！？\n]/).flatMap(settlementClauses));
  return (
    candidates.some((c) => c.pending) &&
    !candidates.some(({ source, pending }) => source && !source.label && !source.denied && !pending)
  );
}

export function unsupportedParty(text: string, facts: string[]) {
  const names = new Set<string>();
  const candidates = facts.flatMap(settlementClauses);
  for (const { source } of candidates) {
    if (source?.payer) names.add(source.payer);
    if (source?.payee) names.add(source.payee);
  }
  const parts = paymentClauses(text);
  const channel = channelPayment(facts);
  const aliases = channel && (!text.includes('无续购承诺') ||
    facts.some((q) => q.includes(channel.issuer + '未承诺续购'))) &&
    channelAliases(channel, parts, new Set([...names, ...facts.flatMap(parties)]));
  for (const [index, part] of parts.entries()) {
    if (lookupOnly(part) || /是否|能否|待核|需查|尚未证实|无法|未见|没有证据/.test(part)) continue;
    // A projected renewal can mention both buyers. Require the named
    // project on the reseller's own receipt and the end user's invoice
    // to that same reseller. The supplier is not one of the buyers.
    const joint = /^我(?:预计|怀疑)(?:该|本)?(.{2,24}?)在?下(?:季度?|月|期)不会产生(.{2,32}?)或(.{2,32}?)的续(?:购|费)实付$/.exec(part);
    if (joint) {
      if (!channel || channel.project !== joint[1] || joint[3] !== channel.issuer ||
          (!schoolRole.test(joint[2]!) && joint[2] !== channel.school)) return true;
      continue;
    }
    const prepayment = /^(?:我预计)?本季(.{2,24}?)服务商确认到账的是(.{2,32}?)的试点渠道预付款$/.exec(part);
    if (prepayment) {
      if (!channel || channel.issuer !== prepayment[2] || channel.service !== prepayment[1] ||
          !facts.some((q) => q.includes(channel.issuer) && q.includes('本季试点'))) return true;
      continue;
    }
    const direct = directRenewal.exec(part);
    if (direct) {
      if (channel?.school !== direct[1]) return true;
      continue;
    }
    const claim = transfer(part);
    if (!claim?.payer && !claim?.payee) continue;
    if (claim.payer && aliases) claim.payer = aliases.get(claim.payer) ?? claim.payer;
    // “A 可能先由 B 垫付，待…后再向 B 付款” keeps A as the future payer.
    const later = /^待.{1,16}后再向/.test(part) &&
      /^(.{2,32}?)可能先?由.{2,32}垫付/.exec(parts[index - 1] ?? '');
    if (later) claim.payer = actor(later[1]!, true);
    // “学校” can refer to a named end user only when there is a single
    // such party across the quoted transfers. It still has to match in
    // the payer role, with the same counterparty and payment status.
    if (claim.payer && schoolRole.test(claim.payer)) {
      const schools = [...names].filter((n) => n.endsWith('学校'));
      if (schools.length !== 1) return true;
      claim.payer = schools[0];
    }
    // Do not infer that the only payer must be a reseller. There must be
    // one such party explicitly identified in the cited material.
    for (const key of ['payer', 'payee'] as const) {
      if (!/^(?:渠道)?经销商$/.test(claim[key] ?? '')) continue;
      const resellers = [...names].filter((name) =>
        facts.some((fact) => fact.split(clauseBreak).some((line) => line.startsWith(name + '作为经销商')))
      );
      if (resellers.length !== 1) return true;
      claim[key] = resellers[0];
    }
    // Bind “A 是某项目的付款人，B 是收款方” to one cited transfer.
    if (claim.label && charge(part)) {
      const next = parts[index + 1];
      const role = next && transfer(next);
      if (role && role.label && !charge(next)) {
        if (claim.payer && role.payee) claim.payee = role.payee;
        if (claim.payee && role.payer) claim.payer = role.payer;
      }
    }
    // A forecast may concern the next bill. Only its named parties must
    // match the evidence, not a payment that has yet to happen.
    const future = (!!later || /预计|怀疑|可能|将|会/.test(part)) && !/已|实际/.test(part);
    const matches = settlementTerms(part, future);
    const supported = candidates.some(({ line, source, pending }) => {
      if (pending || /预计|估计|预测|如果|假设|可能|计划|拟于|是否/.test(line)) return false;
      if (matches && !matches(line)) return false;
      if (!source) return future && !claim.payee && claim.payer === leadingName(line);
      if (claim.label && source.denied) return false;
      if (!future && !claim.label && (source.label || source.denied !== claim.denied)) return false;
      if ((!claim.payer || claim.payer === source.payer) && (!claim.payee || claim.payee === source.payee))
        return true;
      return !!charge(part) && charge(part) === charge(line) && pairedShortNames(claim, source, names);
    });
    if (!supported) return true;
  }
  return false;
}
