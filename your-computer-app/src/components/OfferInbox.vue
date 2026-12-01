<template>
	<view v-if="offer" class="offer-mask" @touchmove.stop.prevent>
		<view class="offer-card">
			<text class="offer-title">隔空投送</text>
			<text class="offer-from">来自 {{ offer.fromName || '电脑' }}</text>
			<text class="offer-file">{{ offer.fileName }}</text>
			<text class="offer-meta">{{ formatBytes(offer.size) }} · 剩余 {{ remainSec }}s</text>
			<view class="offer-actions">
				<button class="offer-btn reject" type="button" :disabled="busy" @click="onReject">
					拒绝
				</button>
				<button class="offer-btn accept" type="button" :disabled="busy" @click="onAccept">
					{{ busy ? '接收中…' : '接受' }}
				</button>
			</view>
		</view>
	</view>
</template>

<script setup lang="ts">
	import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
	import {
		downloadMobileOffer,
		fetchMobileOffers,
		formatBytes,
		loadHostSession,
		registerWithHost,
		respondMobileOffer,
		type MobileIncomingOffer,
	} from '../utils/lan'

	const props = defineProps<{
		hostIp?: string
		hostPort?: number
	}>()

	const offer = ref<MobileIncomingOffer | null>(null)
	const busy = ref(false)
	const nowMs = ref(Date.now())
	const listening = ref(false)
	const lastError = ref('')
	let pollTimer: ReturnType<typeof setInterval> | null = null
	let tickTimer: ReturnType<typeof setInterval> | null = null
	const seen = new Set<string>()
	let prompting = false

	const remainSec = computed(() => {
		if (!offer.value) return 0
		return Math.max(0, Math.ceil((offer.value.expiresAtMs - nowMs.value) / 1000))
	})

	async function ensureSession() {
		let session = loadHostSession()
		const ip = (props.hostIp || session?.ip || '').trim()
		const port = Number(props.hostPort || session?.port || 5252) || 5252
		if (!ip) return null
		if (!session || session.ip !== ip) {
			session = await registerWithHost(ip, port, '手机')
		}
		return session
	}

	async function pollOnce() {
		try {
			const session = await ensureSession()
			if (!session) {
				listening.value = false
				return
			}
			listening.value = true
			lastError.value = ''
			const list = await fetchMobileOffers(session)
			const next = list.find((o) => !seen.has(o.offerId))
			if (!next) {
				if (offer.value && !list.some((o) => o.offerId === offer.value!.offerId)) {
					offer.value = null
				}
				return
			}
			offer.value = next
			// 兜底：系统弹窗，避免自定义层被挡住
			if (!prompting && !busy.value) {
				prompting = true
				uni.showModal({
					title: '隔空投送',
					content: `${next.fromName || '电脑'} 发来「${next.fileName}」（${formatBytes(next.size)}）\n是否接收？`,
					confirmText: '接受',
					cancelText: '拒绝',
					success: (res) => {
						prompting = false
						if (res.confirm) void onAccept()
						else void onReject()
					},
					fail: () => {
						prompting = false
					},
				})
			}
		} catch (e) {
			lastError.value = e instanceof Error ? e.message : '轮询失败'
			listening.value = false
		}
	}

	async function onAccept() {
		const current = offer.value
		if (!current || busy.value) return
		busy.value = true
		try {
			const session = await ensureSession()
			if (!session) throw new Error('未连接电脑')
			await respondMobileOffer(session, current.offerId, true)
			await downloadMobileOffer(session, current)
			seen.add(current.offerId)
			uni.showToast({ title: '已接收', icon: 'success' })
			offer.value = null
		} catch (e) {
			uni.showToast({
				title: e instanceof Error ? e.message : '接收失败',
				icon: 'none',
			})
		} finally {
			busy.value = false
			prompting = false
		}
	}

	async function onReject() {
		const current = offer.value
		if (!current || busy.value) return
		busy.value = true
		try {
			const session = await ensureSession()
			if (!session) throw new Error('未连接电脑')
			await respondMobileOffer(session, current.offerId, false)
			seen.add(current.offerId)
			offer.value = null
		} catch (e) {
			uni.showToast({
				title: e instanceof Error ? e.message : '操作失败',
				icon: 'none',
			})
		} finally {
			busy.value = false
			prompting = false
		}
	}

	function start() {
		void pollOnce()
		if (!pollTimer) pollTimer = setInterval(() => void pollOnce(), 1200)
		if (!tickTimer) {
			tickTimer = setInterval(() => {
				nowMs.value = Date.now()
				if (offer.value && offer.value.expiresAtMs <= Date.now() && !busy.value) {
					seen.add(offer.value.offerId)
					offer.value = null
					prompting = false
				}
			}, 250)
		}
	}

	function stop() {
		if (pollTimer) {
			clearInterval(pollTimer)
			pollTimer = null
		}
		if (tickTimer) {
			clearInterval(tickTimer)
			tickTimer = null
		}
	}

	watch(
		() => [props.hostIp, props.hostPort],
		() => {
			void pollOnce()
		},
	)

	onMounted(() => start())
	onUnmounted(() => stop())

	defineExpose({ listening, lastError, refresh: pollOnce })
</script>

<style scoped>
	.offer-mask {
		position: fixed;
		left: 0;
		right: 0;
		top: 0;
		bottom: 0;
		z-index: 10000;
		background: rgba(0, 0, 0, 0.45);
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 40rpx;
		box-sizing: border-box;
	}

	.offer-card {
		width: 100%;
		max-width: 620rpx;
		background: #fff;
		border-radius: 24rpx;
		padding: 36rpx 32rpx 28rpx;
		box-shadow: 0 16rpx 48rpx rgba(0, 0, 0, 0.18);
	}

	.offer-title {
		display: block;
		font-size: 34rpx;
		font-weight: 700;
		color: #1a1a1a;
		margin-bottom: 12rpx;
	}

	.offer-from {
		display: block;
		font-size: 26rpx;
		color: rgba(0, 0, 0, 0.45);
		margin-bottom: 20rpx;
	}

	.offer-file {
		display: block;
		font-size: 30rpx;
		color: #1a1a1a;
		font-weight: 600;
		word-break: break-all;
		margin-bottom: 8rpx;
	}

	.offer-meta {
		display: block;
		font-size: 24rpx;
		color: #0052d9;
		margin-bottom: 28rpx;
	}

	.offer-actions {
		display: flex;
		flex-direction: row;
		gap: 16rpx;
	}

	.offer-btn {
		flex: 1;
		height: 80rpx;
		line-height: 80rpx;
		border-radius: 12rpx;
		font-size: 28rpx;
		font-weight: 600;
		border: none;
		margin: 0;
		padding: 0;
	}

	.offer-btn::after {
		border: none;
	}

	.offer-btn.reject {
		background: #f2f2f2;
		color: #1a1a1a;
	}

	.offer-btn.accept {
		background: #0052d9;
		color: #fff;
	}

	.offer-btn[disabled] {
		opacity: 0.6;
	}
</style>
