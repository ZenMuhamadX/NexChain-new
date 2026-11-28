/**
 * Registry waiter `nex_getWork` long-poll — koordinasi node-local, BUKAN
 * konsensus.
 *
 * Waiter TIDAK membawa job dan TIDAK memegang `workQueue`. Ia hanya
 * menyimpan satu callback + timer; saat tip berubah (atau timeout), callback
 * dipanggil dan pemanggil (`work.ts`) masuk lagi ke `executeGetWork` biasa.
 * Dengan begitu job selalu disusun di bawah antrean serial yang sama dengan
 * submit, dan bug di sini paling buruk hanya membuat long-poll timeout —
 * rantai tetap benar.
 *
 * Satu waiter per `minerAddress`: dua request long-poll dari miner yang sama
 * tidak boleh menumpuk (yang kedua langsung dijawab job saat ini oleh
 * pemanggil).
 */

export type WaiterWakeReason = 'tip' | 'timeout' | 'superseded' | 'overflow'

/** Batas waiter bersamaan; mencegah koneksi menggantung memboroskan memori. */
export const MAX_WORK_WAITERS = 100

interface Waiter {
	finish: (reason: WaiterWakeReason) => void
}

const waiters = new Map<string, Waiter>()

export const hasWorkWaiter = (minerAddress: string): boolean =>
	waiters.has(minerAddress)

export const getWaiterCount = (): number => waiters.size

/**
 * Tunggu sampai tip berubah / timeout. `minerAddress` adalah kunci tunggal;
 * pemanggil wajib mengecek `hasWorkWaiter` lebih dulu bila ingin menjawab
 * langsung saat sudah ada waiter.
 */
export const waitForWorkChange = (options: {
	minerAddress: string
	timeoutMs: number
}): Promise<WaiterWakeReason> => {
	const { minerAddress, timeoutMs } = options
	if (waiters.has(minerAddress)) return Promise.resolve('superseded')
	if (waiters.size >= MAX_WORK_WAITERS) return Promise.resolve('overflow')

	return new Promise<WaiterWakeReason>((resolve) => {
		let done = false
		let timer: ReturnType<typeof setTimeout> | undefined

		const finish = (reason: WaiterWakeReason): void => {
			if (done) return
			done = true
			if (timer !== undefined) clearTimeout(timer)
			waiters.delete(minerAddress)
			resolve(reason)
		}

		const waitMs = Number.isFinite(timeoutMs)
			? Math.max(0, Math.trunc(timeoutMs))
			: 0
		timer = setTimeout(() => finish('timeout'), waitMs)
		// Timer tidak boleh menahan proses hidup (mis. gate offline).
		if (typeof timer.unref === 'function') timer.unref()
		waiters.set(minerAddress, { finish })
	})
}

/** Batalkan waiter tertentu (mis. tip sudah berubah sebelum waiter terdaftar). */
export const cancelWorkWaiter = (minerAddress: string): boolean => {
	const waiter = waiters.get(minerAddress)
	if (!waiter) return false
	waiter.finish('superseded')
	return true
}

/**
 * Bangunkan SEMUA waiter. Dipanggil dari bus `publishTip` setelah blok
 * ter-commit / rollback reorg selesai. Setiap waiter akan mengecek ulang tip
 * di `executeGetWork`, jadi "bangun" bukan "langsung dapat job baru".
 */
export const wakeAllWorkWaiters = (
	reason: WaiterWakeReason = 'tip',
): number => {
	const current = [...waiters.values()]
	for (const waiter of current) waiter.finish(reason)
	return current.length
}

/** Bersihkan registry (dipakai gate offline). */
export const resetWorkWaiters = (): void => {
	wakeAllWorkWaiters('superseded')
}
