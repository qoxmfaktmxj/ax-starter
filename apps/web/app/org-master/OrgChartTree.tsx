"use client";
import type { OrgChartNode } from "@/packages/contracts/reorganization";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";

// 기준일 조직도와 개편 전후 비교에서 쓰는 조회 전용 트리다.
export function OrgChartTree({
  nodes,
  label,
}: {
  nodes: OrgChartNode[];
  label: string;
}) {
  const { t } = useLanguage();
  const ids = new Set(nodes.map((node) => node.id));
  const children = new Map<string | null, OrgChartNode[]>();
  for (const node of nodes) {
    const parent = ids.has(node.parentId ?? "") ? node.parentId : null;
    children.set(parent, [...(children.get(parent) ?? []), node]);
  }
  const seen = new Set<string>();
  function render(node: OrgChartNode): React.JSX.Element | null {
    if (seen.has(node.id)) return null;
    seen.add(node.id);
    const nested = (children.get(node.id) ?? []).map(render).filter(Boolean);
    return (
      <li key={node.id}>
        <div className="orgMasterBranch">
          <strong>{node.name}</strong>
          <span>{node.code}</span>
          <span>
            {formatMessage(t("직접 {0}명 / 전체 {1}명"), [
              node.directCount,
              node.totalCount,
            ])}
          </span>
        </div>
        {nested.length > 0 && <ul>{nested}</ul>}
      </li>
    );
  }
  if (!nodes.length)
    return <p className="orgMasterMessage">{t("등록된 부서가 없습니다.")}</p>;
  return (
    <ul className="orgMasterTree" aria-label={t(label)}>
      {(children.get(null) ?? []).map(render)}
      {nodes.filter((node) => !seen.has(node.id)).map(render)}
    </ul>
  );
}
