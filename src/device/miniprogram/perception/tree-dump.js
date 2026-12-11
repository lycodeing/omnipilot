// dumpTree 的缓存适配：连接由门面注入；此处只复用 TreeCache 与共享 treeHash。
import { TreeCache } from '../../cache.js';
import { treeHash } from '../../uitree.js';
import { domJsonToUiNodes } from './dom-to-uitree.js';

export function createTreeDump({ readDom, cache = new TreeCache(), now = Date.now, maxNodes, getRoute = null, tabBar = null } = {}) {
  if (typeof readDom !== 'function') throw new TypeError('readDom 必须是函数');
  return async function dumpTree({ fresh = false, timeoutMs } = {}) {
    const route = getRoute ? await getRoute().catch(() => null) : null;
    if (!fresh) {
      const hit = cache.peek(route);
      if (hit) {
        cache.recordHit();
        return { nodes: hit.nodes, hash: hit.hash, dumpMs: 0, fromCache: true, cachedAt: hit.ts };
      }
    }
    cache.recordMiss();
    const startedAt = now();
    const snapshot = await readDom({ fresh, timeoutMs });
    const nodes = domJsonToUiNodes(snapshot, { maxNodes });
    // 门面可回传已生成的 tabBar UiNode，避免 readDom 与 tabBar 回调重复读取配置和视口。
    // 独立感知层调用仍沿用原 tabBar({snapshot}) 回调契约。
    const tabNodes = [];
    if (Array.isArray(snapshot?.tabBar)) tabNodes.push(...snapshot.tabBar);
    if (tabBar) {
      const tabBarResult = await tabBar({ snapshot, fresh, timeoutMs });
      if (tabBarResult?.nodes?.length) tabNodes.push(...tabBarResult.nodes);
    }
    if (tabNodes.length) {
      // 自定义 tabBar 已在页面 DOM 里时，主遍历会收录一份无 pagePath 的节点，追加的实测节点
      // 又带一份——树里出现重复 tab，模型/定位会混淆。按 text+resourceId+bounds 去重：
      // 保留带 pagePath/isTabBar 元数据的追加版本。
      const keyOf = (n) => `${n.text}\u0001${n.resourceId}\u0001${n.bounds.join(',')}`;
      const tabKeys = new Set(tabNodes.map(keyOf));
      const kept = nodes.filter((n) => !tabKeys.has(keyOf(n)));
      nodes.length = 0;
      nodes.push(...kept, ...tabNodes);
    }
    const hash = treeHash(nodes);
    cache.recordDump();
    cache.set({ nodes, hash, route });
    return { nodes, hash, dumpMs: Math.max(0, now() - startedAt), fromCache: false, cachedAt: now() };
  };
}
