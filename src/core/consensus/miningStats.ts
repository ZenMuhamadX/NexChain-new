import { getWaiterCount } from './workWaiters'

/**
 * Statistik mining **in-memory** (bukan state rantai, bukan konsensus).
 *
 * Tujuan: `nex_getMiningStats` bisa menjawab "job dibuat berapa, submit
 * diterima/ditolak berapa, ada waiter long-poll berapa" tanpa menulis apa pun
 * ke LevelDB. Hilang saat node restart — itu memang yang diinginkan: angka ini
 * adalah observabilitas proses, bukan fakta on-chain.
 *
 * Modul ini murni (tanpa I/O) sehingga aman diimpor gate offline.
 */

export interface MiningJobStat {
	jobId: string
	height: number
	difficulty: string
	minerAddress: string
	at: number
}

export interface MiningAcceptedStat {
	height: number
	hash: string
	difficulty: string
	minerAddress: string
	at: number
}

export interface MinerTelemetry {
	minerAddress: string
	/** Hash/detik terakhir yang dilaporkan miner (0 bila belum pernah). */
	hashRate: number
	jobId: string | null
	height: number | null
	updatedAt: number
}

export interface MiningStats {
	startedAt: number
	uptimeMs: number
	workRequests: number
	workRejected: number
	jobsCreated: number
	jobsReused: number
	longPollRequests: number
	longPollWakes: number
	longPollTimeouts: number
	activeWaiters: number
	submits: number
	accepted: number
	stale: number
	invalidHash: number
	lowDifficulty: number
	rejected: number
	lastWorkError: string | null
	lastJob: MiningJobStat | null
	lastAccepted: MiningAcceptedStat | null
	miners: MinerTelemetry[]
}

const startedAt = Date.now()

let workRequests = 0
let workRejected = 0
let jobsCreated = 0
let jobsReused = 0
let longPollRequests = 0
let longPollWakes = 0
let longPollTimeouts = 0
let submits = 0
let accepted = 0
let stale = 0
let invalidHash = 0
let lowDifficulty = 0
let rejected = 0
let lastWorkError: string | null = null
let lastJob: MiningJobStat | null = null
let lastAccepted: MiningAcceptedStat | null = null

const miners = new Map<string, MinerTelemetry>()

/** Batas entri telemetry miner agar node tidak bocor memori oleh address acak. */
export const MAX_MINER_TELEMETRY = 100

const touchMiner = (minerAddress: string): MinerTelemetry => {
	const existing = miners.get(minerAddress)
	if (existing) return existing
	if (miners.size >= MAX_MINER_TELEMETRY) {
		// Map mempertahankan urutan insert: entri pertama = paling lama.
		const oldest = miners.keys().next().value
		if (oldest !== undefined) miners.delete(oldest)
	}
	const created: MinerTelemetry = {
		minerAddress,
		hashRate: 0,
		jobId: null,
		height: null,
		updatedAt: 0,
	}
	miners.set(minerAddress, created)
	return created
}

export const recordWorkRequest = (): void => {
	workRequests++
}

export const recordWorkRejected = (reason: string): void => {
	workRejected++
	lastWorkError = reason
}

export const recordJobCreated = (job: {
	jobId: string
	height: number
	difficulty: string
	minerAddress: string
}): void => {
	jobsCreated++
	lastJob = { ...job, at: Date.now() }
}

export const recordJobReused = (job: {
	jobId: string
	height: number
	difficulty: string
	minerAddress: string
}): void => {
	jobsReused++
	lastJob = { ...job, at: Date.now() }
}

export const recordLongPollRequest = (): void => {
	longPollRequests++
}

export const recordLongPollWake = (): void => {
	longPollWakes++
}

export const recordLongPollTimeout = (): void => {
	longPollTimeouts++
}

export const recordSubmitRequest = (): void => {
	submits++
}

export const recordSubmitAccepted = (result: {
	height: number
	hash: string
	difficulty: string
	minerAddress: string
}): void => {
	accepted++
	lastAccepted = { ...result, at: Date.now() }
}

/**
 * Klasifikasi error submit berdasarkan pesan yang SUDAH menjadi kontrak
 * `nex_submitWork` (lihat `work.ts`). String dipakai karena `SubmitErr` memang
 * hanya membawa `error`; mengubahnya menjadi enum akan mengubah wire.
 */
export const recordSubmitRejected = (error: string): void => {
	if (error.startsWith('Stale job')) stale++
	else if (error.startsWith('Hash does not match')) invalidHash++
	else if (error.startsWith('Hash does not meet difficulty')) lowDifficulty++
	else rejected++
}

export const recordMinerTelemetry = (data: {
	minerAddress: string
	hashRate: number
	jobId: string | null
	height: number | null
}): void => {
	const entry = touchMiner(data.minerAddress)
	entry.hashRate = data.hashRate
	entry.jobId = data.jobId
	entry.height = data.height
	entry.updatedAt = Date.now()
}

/** Salinan snapshot — pemanggil tidak bisa memutasi state internal. */
export const getMiningStats = (): MiningStats => ({
	startedAt,
	uptimeMs: Date.now() - startedAt,
	workRequests,
	workRejected,
	jobsCreated,
	jobsReused,
	longPollRequests,
	longPollWakes,
	longPollTimeouts,
	activeWaiters: getWaiterCount(),
	submits,
	accepted,
	stale,
	invalidHash,
	lowDifficulty,
	rejected,
	lastWorkError,
	lastJob: lastJob ? { ...lastJob } : null,
	lastAccepted: lastAccepted ? { ...lastAccepted } : null,
	miners: [...miners.values()].map((entry) => ({ ...entry })),
})

/** Reset untuk gate offline (tidak dipakai jalur produksi). */
export const resetMiningStats = (): void => {
	workRequests = 0
	workRejected = 0
	jobsCreated = 0
	jobsReused = 0
	longPollRequests = 0
	longPollWakes = 0
	longPollTimeouts = 0
	submits = 0
	accepted = 0
	stale = 0
	invalidHash = 0
	lowDifficulty = 0
	rejected = 0
	lastWorkError = null
	lastJob = null
	lastAccepted = null
	miners.clear()
}
