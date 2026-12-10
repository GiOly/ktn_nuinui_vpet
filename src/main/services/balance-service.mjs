/**
 * 6-tier Balance / Quota checking service (dsh-pet parity, Kotone money-lover flavor!).
 * Supports:
 *   - DeepSeek Official API (`/user/balance`)
 *   - Custom JSON endpoint (`{ balance, usedPercent, currency, label }`)
 * Maps usage percentage onto 6 tiers (0 = 钱袋满溢 ... 5 = 分文不剩).
 */

import { BALANCE_TIER_LABELS } from '../../core/constants.mjs';
import { balanceTierIndex } from '../../core/animation-scheduler.mjs';

export function createBalanceService({ getConfig }) {
  let lastResult = null;

  async function query(overrideProvider = null) {
    const cfg = getConfig();
    const balCfg = cfg.balance || {};
    const provider = overrideProvider || balCfg.provider || 'deepseek';

    if (provider === 'none') {
      return { available: false, reason: '余额查询已关闭', tier: 2 };
    }

    if (provider === 'deepseek') {
      const apiKey = (balCfg.apiKey && balCfg.apiKey.trim()) || (cfg.ai?.apiKey && cfg.ai.apiKey.trim());
      if (!apiKey) {
        return {
          available: false,
          provider,
          reason: '未配置 DeepSeek API Key，请在「设置 → AI 与余额」中填写后查看存折余额哦♪',
          tier: 3
        };
      }
      const res = await fetch('https://api.deepseek.com/user/balance', {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }
      });
      if (!res.ok) {
        return { available: false, provider, reason: `DeepSeek 余额查询失败 (HTTP ${res.status})`, tier: 4 };
      }
      const data = await res.json();
      const info = data?.balance_infos?.[0];
      const total = Number(info?.total_balance ?? 0);
      const granted = Number(info?.granted_balance ?? 0);
      const toppedUp = Number(info?.topped_up_balance ?? total);
      const currency = info?.currency || 'CNY';
      // Estimate fullness tier from remaining balance (CNY >= 50 full, <= 0 empty)
      const usedPct = total <= 0 ? 100 : total >= 50 ? 5 : Math.round((1 - total / 50) * 95);
      const tier = balanceTierIndex(usedPct);
      lastResult = {
        available: true,
        provider,
        total,
        granted,
        toppedUp,
        currency,
        usedPercent: usedPct,
        tier,
        tone: usedPct >= 80 ? 'crit' : usedPct >= 55 ? 'warn' : 'ok',
        tierLabel: BALANCE_TIER_LABELS[tier],
        fetchedAt: Date.now()
      };
      return lastResult;
    }

    if (provider === 'custom') {
      if (!balCfg.customUrl) {
        return { available: false, provider, reason: '未配置自定义余额接口 URL', tier: 3 };
      }
      const headers = { Accept: 'application/json' };
      if (balCfg.customToken) headers.Authorization = `Bearer ${balCfg.customToken}`;
      const res = await fetch(balCfg.customUrl, { headers });
      if (!res.ok) {
        return { available: false, provider, reason: `自定义余额查询失败 (HTTP ${res.status})`, tier: 4 };
      }
      const data = await res.json();
      const usedPct = Number.isFinite(data.usedPercent) ? data.usedPercent : 50;
      const tier = balanceTierIndex(usedPct);
      lastResult = {
        available: true,
        provider,
        total: data.balance ?? data.total ?? 0,
        granted: Number(data.granted ?? 0),
        toppedUp: Number(data.toppedUp ?? data.balance ?? data.total ?? 0),
        currency: data.currency || 'CNY',
        label: data.label || '',
        usedPercent: usedPct,
        tier,
        tone: usedPct >= 80 ? 'crit' : usedPct >= 55 ? 'warn' : 'ok',
        tierLabel: BALANCE_TIER_LABELS[tier],
        fetchedAt: Date.now()
      };
      return lastResult;
    }

    return { available: false, provider, reason: `不支持的余额服务商：${provider}`, tier: 3 };
  }

  function formatBubble(result = lastResult, lang = 'zh') {
    if (!result) {
      return lang === 'ja' ? 'まだ残高チェックしてないっす～' : '还没查过余额呢～';
    }
    if (!result.available) return result.reason;
    const tierLabel = BALANCE_TIER_LABELS[result.tier]?.[lang] || '';
    const amount = `${result.total} ${result.currency}`;
    if (lang === 'ja') {
      return result.tier <= 1
        ? `💰 ${tierLabel}！残高 ${amount} っす！ むふふ、通帳見るの最高ぉ～♪`
        : result.tier >= 4
          ? `💸 ${tierLabel}…残高 ${amount} しかないっす！ 節約しないとぉ！`
          : `🪙 ${tierLabel}｜残高 ${amount} ですぅ～`;
    }
    return result.tier <= 1
      ? `💰 ${tierLabel}！余额 ${amount} っす！呼呼呼，看存折数字真开心～♪`
      : result.tier >= 4
        ? `💸 ${tierLabel}…只剩 ${amount} 了啦！得省着点花咯！`
        : `🪙 ${tierLabel}｜当前余额 ${amount} 哦～`;
  }

  return {
    query,
    getLast: () => lastResult,
    formatBubble
  };
}
