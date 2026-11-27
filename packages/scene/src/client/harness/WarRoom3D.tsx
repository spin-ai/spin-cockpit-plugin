// @ts-nocheck
/**
 * Vendored from Cockpit Harness (`spin-cockpit-harness/src/office/`), MIT.
 *
 * Copied rather than re-created: the composition (isometric workbench, war
 * room, carrier deck) is hand-tuned art direction, not something a generic
 * low-poly scene reproduces. Only the data source changed — these modules now
 * read the adapter's `OfficeModel` built from live dsh sessions.
 */
import { useEffect, useRef } from "react";
import type { OfficeModel } from './model.js';
import type { SceneMotion } from './SceneConfigPanel.js';
import { mountWarRoom3D, type WarRoom3DApi } from './warroom-scene.js';

/**
 * 作战室 3D 舞台的 React 外壳。
 * three.js 实例与逐帧投影都在命令式模块里，React 只负责把真实 OfficeModel 推进去，
 * 避免 60fps 重渲染整棵组件树。
 */
export function WarRoom3D({ model, now, selectedId, onSelect, motion, reduced, theme }: {
  model: OfficeModel;
  now: number;
  selectedId: string | null;
  onSelect: (id: string) => void;
  motion: SceneMotion;
  reduced: boolean;
  /** Palette the stage should use; the Host owns its own document attribute. */
  theme: 'light' | 'dark';
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const apiRef = useRef<WarRoom3DApi | null>(null);
  const live = useRef({ model, now, selectedId, motion, reduced, onSelect, theme });
  live.current = { model, now, selectedId, motion, reduced, onSelect, theme };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    apiRef.current = mountWarRoom3D({
      host,
      getModel: () => live.current.model,
      getSelected: () => live.current.selectedId,
      getNow: () => live.current.now,
      getMotion: () => ({ tier: live.current.motion.tier, reduced: live.current.reduced, walk: live.current.motion.walk }),
      getTheme: () => live.current.theme,
      onSelect: (id) => live.current.onSelect(id),
    });
    return () => {
      apiRef.current?.dispose();
      apiRef.current = null;
    };
  }, []);

  /* 只在真实状态 / 主屏内容 / 分钟变化时重画纹理，不跟着 now 每秒刷 */
  const signature = [
    model.board.title,
    model.board.key,
    model.board.progress,
    model.board.rows.map((r) => `${r.key}:${r.state}`).join(","),
    model.actors.map((a) => `${a.agent.id}:${a.zone}:${a.tone}:${a.statusLabel}:${a.seat ?? "-"}`).join("|"),
    Math.floor(now / 60_000),
  ].join("~");
  useEffect(() => {
    apiRef.current?.update();
  }, [signature]);

  useEffect(() => {
    apiRef.current?.setSelected(selectedId);
  }, [selectedId]);

  useEffect(() => {
    apiRef.current?.setMotion(motion.tier, reduced, motion.walk);
  }, [motion.tier, motion.walk, reduced]);

  useEffect(() => {
    apiRef.current?.setTheme(theme);
  }, [theme]);

  return (
    <div className="war3d-frame">
      <div className="war3d" ref={hostRef} />
      <span className="war3d-badge">WAR ROOM · THREE.JS</span>
      <span className="war3d-hint">拖动 / 移动鼠标 = 轻微视角偏移 · 双击复位</span>
    </div>
  );
}
