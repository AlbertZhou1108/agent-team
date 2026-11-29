/**
 * 宿主执行面会话池与两段式停机管理器（ADR 0018 底座收敛）。
 */
export function createHostSessionManager({ defaultGraceMs = 3000 } = {}) {
  const runtimes = new Map();

  return {
    register(key, runtime) {
      runtimes.set(key, runtime);
      return runtime;
    },
    unregister(key) {
      return runtimes.delete(key);
    },
    get(key) {
      return runtimes.get(key);
    },
    entries() {
      return runtimes.entries();
    },
    async stopWithGrace(key, { abort, done, graceMs = defaultGraceMs, onForceStop } = {}) {
      const runtime = runtimes.get(key) ?? null;
      abort?.();
      let doneSettled = !done;
      const donePromise = done
        ? Promise.resolve(done).then(
          () => { doneSettled = true; return 'settled'; },
          () => { doneSettled = true; return 'settled'; },
        )
        : Promise.resolve('settled');

      let timer = null;
      const outcome = await Promise.race([
        donePromise,
        new Promise(resolve => {
          timer = setTimeout(() => resolve('timeout'), Math.max(0, graceMs));
        }),
      ]);
      clearTimeout(timer);
      if (outcome !== 'timeout' || doneSettled) {
        return { forced: false };
      }
      try {
        await runtime?.forceStop?.();
      } finally {
        try {
          await onForceStop?.();
        } finally {
          await donePromise;
        }
      }
      return { forced: true };
    },
    async closeAll() {
      const items = [...runtimes.values()];
      await Promise.allSettled([
        ...items.map(runtime => runtime?.cancelProbe?.()),
        ...items.map(runtime => runtime?.close?.()),
      ]);
      runtimes.clear();
    },
  };
}
