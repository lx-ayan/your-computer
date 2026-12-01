/** 局域网共享 API（对接电脑端 TCP 5252 HTTP） */

export const LAN_PORT = 5252
export const LAN_MAGIC = 'YC_LAN1'

export type LanDevice = {
	id: string
	name: string
	avatarDataUrl?: string | null
	ip: string
	port: number
}

export type ShareFileItem = {
	name: string
	size: number
	mtimeMs: number
	isDir: boolean
}

export function deviceBaseUrl(ip: string, port: number = LAN_PORT): string {
	return `http://${ip}:${port}`
}

function requestJson<T>(
	url: string,
	options: {
		method?: 'GET' | 'POST'
		timeout?: number
		header?: Record<string, string>
		data?: any
	} = {},
): Promise<T> {
	return new Promise((resolve, reject) => {
		uni.request({
			url,
			method: options.method || 'GET',
			timeout: options.timeout ?? 2500,
			header: {
				Accept: 'application/json',
				...(options.header || {}),
			},
			data: options.data,
			success: (res) => {
				if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
					resolve(res.data as T)
					return
				}
				const body = res.data as { error?: string } | string
				const msg =
					typeof body === 'object' && body && body.error
						? body.error
						: `请求失败 (${res.statusCode || 0})`
				reject(new Error(msg))
			},
			fail: (err) => {
				reject(new Error(err.errMsg || '网络错误'))
			},
		})
	})
}

export async function fetchDeviceInfo(
	ip: string,
	port: number = LAN_PORT,
	timeout = 1800,
): Promise<LanDevice | null> {
	const cleaned = (ip || '').trim()
	if (!cleaned) return null
	try {
		const data = await requestJson<{
			ok?: boolean
			magic?: string
			id?: string
			name?: string
			avatarDataUrl?: string | null
			port?: number
			enabled?: boolean
		}>(`${deviceBaseUrl(cleaned, port)}/api/info`, { timeout })
		if (!data || data.magic !== LAN_MAGIC || data.enabled === false) {
			return null
		}
		return {
			id: data.id || `${cleaned}:${port}`,
			name: (data.name || '').trim() || 'Your Computer',
			avatarDataUrl: data.avatarDataUrl,
			ip: cleaned,
			port: data.port || port,
		}
	} catch {
		return null
	}
}

export async function listShareFiles(
	ip: string,
	port: number = LAN_PORT,
): Promise<ShareFileItem[]> {
	const data = await requestJson<{ ok?: boolean; files?: ShareFileItem[] }>(
		`${deviceBaseUrl(ip, port)}/api/share`,
		{ timeout: 8000 },
	)
	return Array.isArray(data.files) ? data.files : []
}

export function shareFileUrl(
	ip: string,
	fileName: string,
	port: number = LAN_PORT,
): string {
	return `${deviceBaseUrl(ip, port)}/api/share/${encodeURIComponent(fileName)}`
}

function guessExtFromPath(filePath: string): string {
	const m = filePath.match(/\.([a-zA-Z0-9]{1,8})(?:\?|$)/)
	return m ? `.${m[1].toLowerCase()}` : ''
}

export function normalizeUploadName(fileName?: string, filePath?: string): string {
	let name = (fileName || '').trim()
	if (!name || name === 'blob' || name === 'file' || name === 'image') {
		const fromPath = (filePath || '').split(/[/\\]/).pop() || ''
		name = fromPath && fromPath !== 'blob' ? fromPath : `upload-${Date.now()}`
	}
	if (!name.includes('.')) {
		const ext = guessExtFromPath(filePath || '') || '.bin'
		name = `${name}${ext}`
	}
	return name.replace(/[<>:"/\\|?*]/g, '_')
}

export function uploadShareFile(
	ip: string,
	filePath: string,
	fileName?: string,
	port: number = LAN_PORT,
): Promise<{ fileName: string; size: number }> {
	const finalName = normalizeUploadName(fileName, filePath)
	return new Promise((resolve, reject) => {
		uni.uploadFile({
			url: `${deviceBaseUrl(ip, port)}/api/share`,
			filePath,
			name: 'file',
			timeout: 1000 * 60 * 5,
			header: {
				'X-File-Name': encodeURIComponent(finalName),
				'X-From-Name': encodeURIComponent('手机'),
			},
			formData: {
				filename: finalName,
				fileName: finalName,
			},
			success: (res) => {
				if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
					try {
						const body = JSON.parse(res.data || '{}') as {
							ok?: boolean
							fileName?: string
							size?: number
							error?: string
						}
						if (body.ok === false) {
							reject(new Error(body.error || '上传失败'))
							return
						}
						resolve({
							fileName: body.fileName || finalName,
							size: body.size || 0,
						})
					} catch {
						resolve({ fileName: finalName, size: 0 })
					}
					return
				}
				if (res.statusCode === 403) {
					reject(new Error('电脑已拒绝或超时未接收'))
					return
				}
				let msg = `上传失败 (${res.statusCode || 0})`
				try {
					const body = JSON.parse(res.data || '{}') as { error?: string }
					if (body.error) msg = body.error
				} catch {}
				reject(new Error(msg))
			},
			fail: (err) => reject(new Error(err.errMsg || '上传失败')),
		})
	})
}

/** H5：用 a[download] 落盘；App：uni.downloadFile + saveFile */
export function downloadShareFile(
	ip: string,
	fileName: string,
	port: number = LAN_PORT,
): Promise<string> {
	const url = shareFileUrl(ip, fileName, port)

	// H5
	if (typeof document !== 'undefined' && typeof fetch === 'function') {
		return fetch(url)
			.then(async (res) => {
				if (!res.ok) throw new Error(`下载失败 (${res.status})`)
				const blob = await res.blob()
				const objectUrl = URL.createObjectURL(blob)
				const a = document.createElement('a')
				a.href = objectUrl
				a.download = fileName
				a.style.display = 'none'
				document.body.appendChild(a)
				a.click()
				document.body.removeChild(a)
				setTimeout(() => URL.revokeObjectURL(objectUrl), 2000)
				return objectUrl
			})
			.catch((e) => {
				throw new Error(e instanceof Error ? e.message : '下载失败')
			})
	}

	return new Promise((resolve, reject) => {
		uni.downloadFile({
			url,
			timeout: 1000 * 60 * 30,
			success: (res) => {
				if (res.statusCode === 200 && res.tempFilePath) {
					uni.saveFile({
						tempFilePath: res.tempFilePath,
						success: (saved) => resolve(saved.savedFilePath || res.tempFilePath),
						fail: () => resolve(res.tempFilePath),
					})
					return
				}
				reject(new Error(`下载失败 (${res.statusCode || 0})`))
			},
			fail: (err) => reject(new Error(err.errMsg || '下载失败')),
		})
	})
}

function isPrivateLanIp(ip: string): boolean {
	if (!ip || ip.startsWith('127.') || ip.startsWith('0.') || ip.startsWith('169.254.')) {
		return false
	}
	const parts = ip.split('.').map((n) => Number(n))
	if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return false
	// 优先家用/办公常见网段，降低虚拟网卡 172.x 误扫
	if (parts[0] === 192 && parts[1] === 168) return true
	if (parts[0] === 10) return true
	if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
	return false
}

function lanIpScore(ip: string): number {
	if (ip.startsWith('192.168.')) return 30
	if (ip.startsWith('10.')) return 20
	if (ip.startsWith('172.')) return 10
	return 0
}

/** H5：通过 WebRTC 收集本机局域网 IP（可能多个） */
function detectIpsViaWebRtc(): Promise<string[]> {
	return new Promise((resolve) => {
		try {
			const RTCPeerConnection =
				(window as any).RTCPeerConnection ||
				(window as any).webkitRTCPeerConnection ||
				(window as any).mozRTCPeerConnection
			if (!RTCPeerConnection) {
				resolve([])
				return
			}
			const pc = new RTCPeerConnection({ iceServers: [] })
			const found = new Set<string>()
			const finish = () => {
				try {
					pc.close()
				} catch {}
				resolve(
					Array.from(found).sort((a, b) => lanIpScore(b) - lanIpScore(a)),
				)
			}
			setTimeout(finish, 1600)
			pc.createDataChannel('yc')
			pc.onicecandidate = (event: any) => {
				const cand = event?.candidate?.candidate as string | undefined
				if (!cand) {
					if (event?.candidate === null) finish()
					return
				}
				const m = cand.match(/([0-9]{1,3}(\.[0-9]{1,3}){3})/)
				if (!m) return
				const ip = m[1]
				if (isPrivateLanIp(ip)) found.add(ip)
			}
			pc.createOffer()
				.then((offer: any) => pc.setLocalDescription(offer))
				.catch(() => finish())
		} catch {
			resolve([])
		}
	})
}

/** 获取本机局域网 IP 列表（App / H5） */
export async function getLocalLanIps(): Promise<string[]> {
	const ips: string[] = []
	const api = (uni as any).getLocalIPAddress
	if (typeof api === 'function') {
		const fromApp = await new Promise<string | null>((resolve) => {
			api({
				success: (res: { localip?: string }) => {
					const ip = (res.localip || '').trim()
					resolve(ip || null)
				},
				fail: () => resolve(null),
			})
		})
		if (fromApp && isPrivateLanIp(fromApp)) ips.push(fromApp)
	}
	if (typeof window !== 'undefined') {
		const more = await detectIpsViaWebRtc()
		for (const ip of more) {
			if (!ips.includes(ip)) ips.push(ip)
		}
	}
	return ips.sort((a, b) => lanIpScore(b) - lanIpScore(a))
}

export async function getLocalLanIp(): Promise<string | null> {
	const ips = await getLocalLanIps()
	return ips[0] || null
}

export function subnetPrefix(ip: string): string | null {
	const parts = (ip || '').trim().split('.')
	if (parts.length < 3) return null
	const nums = parts.slice(0, 3).map((p) => Number(p))
	if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null
	return `${nums[0]}.${nums[1]}.${nums[2]}`
}

/**
 * 扫描同网段开启局域网的电脑。
 * hintIp：H5 可传入手动输入的 IP，用来推算网段。
 */
export async function scanLanDevices(
	onProgress?: (done: number, total: number) => void,
	hintIp?: string,
): Promise<LanDevice[]> {
	const localIps = await getLocalLanIps()
	const prefixes = new Set<string>()
	const hintPrefix = subnetPrefix(hintIp || '')
	if (hintPrefix) prefixes.add(hintPrefix)
	for (const ip of localIps) {
		const p = subnetPrefix(ip)
		if (p) prefixes.add(p)
	}
	const hasHomeLan = Array.from(prefixes).some(
		(p) => p.startsWith('192.168.') || p.startsWith('10.'),
	)
	// H5 常先拿到 Hyper-V/WSL 的 172.x，补扫常见家用网段
	if (!hintPrefix && !hasHomeLan) {
		prefixes.add('192.168.1')
		prefixes.add('192.168.0')
	}
	if (!prefixes.size) {
		onProgress?.(0, 0)
		throw new Error('无法识别网段，请先填写电脑 IP 再扫描')
	}

	// 不跳过本机 IP：H5 与电脑同机时，本机 IP 就是目标电脑
	const hosts: string[] = []
	for (const prefix of prefixes) {
		for (let i = 1; i <= 254; i++) {
			hosts.push(`${prefix}.${i}`)
		}
	}

	const found = new Map<string, LanDevice>()
	const concurrency = 32
	let cursor = 0
	let done = 0
	const total = hosts.length
	onProgress?.(0, total)

	async function worker() {
		while (cursor < hosts.length) {
			const idx = cursor++
			const ip = hosts[idx]
			const device = await fetchDeviceInfo(ip, LAN_PORT, 800)
			if (device) {
				found.set(device.id || device.ip, device)
			}
			done += 1
			onProgress?.(done, total)
		}
	}

	const workers = Array.from({ length: concurrency }, () => worker())
	await Promise.all(workers)
	return Array.from(found.values()).sort((a, b) =>
		a.name.localeCompare(b.name, 'zh'),
	)
}

export function formatBytes(size: number): string {
	if (!size || size < 0) return '0 B'
	const units = ['B', 'KB', 'MB', 'GB', 'TB']
	let n = size
	let i = 0
	while (n >= 1024 && i < units.length - 1) {
		n /= 1024
		i += 1
	}
	return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${units[i]}`
}

/* ========== 桌面 → 手机 投送收件箱 ========== */

export type MobileHostSession = {
	ip: string
	port: number
	deviceId: string
	deviceName: string
}

export type MobileIncomingOffer = {
	offerId: string
	fileName: string
	size: number
	fromId: string
	fromName: string
	fromIp: string
	expiresAtMs: number
}

const HOST_KEY = 'yc_mobile_host'
const DEVICE_ID_KEY = 'yc_mobile_device_id'

export function getOrCreateDeviceId(): string {
	try {
		const exist = uni.getStorageSync(DEVICE_ID_KEY)
		if (exist && typeof exist === 'string') return exist
	} catch {}
	const id = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
	try {
		uni.setStorageSync(DEVICE_ID_KEY, id)
	} catch {}
	return id
}

export function loadHostSession(): MobileHostSession | null {
	try {
		const raw = uni.getStorageSync(HOST_KEY)
		if (!raw) return null
		const obj = typeof raw === 'string' ? JSON.parse(raw) : raw
		if (obj?.ip && obj?.deviceId) return obj as MobileHostSession
	} catch {}
	return null
}

export function saveHostSession(session: MobileHostSession) {
	try {
		uni.setStorageSync(HOST_KEY, JSON.stringify(session))
	} catch {}
}

export async function registerWithHost(
	ip: string,
	port: number = LAN_PORT,
	name = '手机',
): Promise<MobileHostSession> {
	const deviceId = getOrCreateDeviceId()
	const data = await requestJson<{
		ok?: boolean
		id?: string
		name?: string
		error?: string
	}>(`${deviceBaseUrl(ip, port)}/api/mobile/register`, {
		method: 'POST',
		timeout: 5000,
		header: { 'Content-Type': 'application/json' },
		data: { id: deviceId, name },
	})
	if (data.ok === false) throw new Error(data.error || '注册失败')
	const session: MobileHostSession = {
		ip,
		port,
		deviceId: data.id || deviceId,
		deviceName: data.name || name,
	}
	saveHostSession(session)
	return session
}

export async function fetchMobileOffers(
	session: MobileHostSession,
): Promise<MobileIncomingOffer[]> {
	const data = await requestJson<{
		ok?: boolean
		offers?: any[]
	}>(
		`${deviceBaseUrl(session.ip, session.port)}/api/mobile/offers?deviceId=${encodeURIComponent(session.deviceId)}`,
		{ timeout: 4000 },
	)
	if (!Array.isArray(data.offers)) return []
	return data.offers.map((o) => ({
		offerId: o.offerId || o.offer_id || '',
		fileName: o.fileName || o.file_name || 'file',
		size: Number(o.size || 0),
		fromId: o.fromId || o.from_id || '',
		fromName: o.fromName || o.from_name || '电脑',
		fromIp: o.fromIp || o.from_ip || '',
		expiresAtMs: Number(o.expiresAtMs || o.expires_at_ms || 0),
	}))
}

export async function respondMobileOffer(
	session: MobileHostSession,
	offerId: string,
	accept: boolean,
): Promise<void> {
	const data = await requestJson<{ ok?: boolean; error?: string }>(
		`${deviceBaseUrl(session.ip, session.port)}/api/mobile/offers/${encodeURIComponent(offerId)}/respond`,
		{
			method: 'POST',
			timeout: 8000,
			header: { 'Content-Type': 'application/json' },
			data: { accept },
		},
	)
	if (data.ok === false) throw new Error(data.error || '响应失败')
}

export async function downloadMobileOffer(
	session: MobileHostSession,
	offer: MobileIncomingOffer,
): Promise<string> {
	const url = `${deviceBaseUrl(session.ip, session.port)}/api/mobile/offers/${encodeURIComponent(offer.offerId)}/file`
	if (typeof document !== 'undefined' && typeof fetch === 'function') {
		const res = await fetch(url)
		if (!res.ok) throw new Error(`下载失败 (${res.status})`)
		const blob = await res.blob()
		const objectUrl = URL.createObjectURL(blob)
		const a = document.createElement('a')
		a.href = objectUrl
		a.download = offer.fileName || 'file'
		a.style.display = 'none'
		document.body.appendChild(a)
		a.click()
		document.body.removeChild(a)
		setTimeout(() => URL.revokeObjectURL(objectUrl), 2000)
		return objectUrl
	}
	return await new Promise((resolve, reject) => {
		uni.downloadFile({
			url,
			timeout: 1000 * 60 * 30,
			success: (res) => {
				if (res.statusCode === 200 && res.tempFilePath) {
					uni.saveFile({
						tempFilePath: res.tempFilePath,
						success: (saved) => resolve(saved.savedFilePath || res.tempFilePath),
						fail: () => resolve(res.tempFilePath),
					})
					return
				}
				reject(new Error(`下载失败 (${res.statusCode || 0})`))
			},
			fail: (err) => reject(new Error(err.errMsg || '下载失败')),
		})
	})
}
