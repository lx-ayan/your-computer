<template>
	<view class="page">
		<OfferInbox />
		<view class="hero">
			<text class="hero-title">局域网共享</text>
			<text class="hero-desc">发现已开启局域网的电脑，互传文件到 .share</text>
		</view>

		<view class="toolbar">
			<button class="btn btn-primary" type="button" :disabled="scanning" @click="onScan">
				{{ scanning ? `扫描中 ${scanPct}%` : '扫描局域网' }}
			</button>
		</view>

		<view class="manual card">
			<text class="section-title">手动添加</text>
			<input
				class="ip-input"
				type="text"
				v-model="manualIp"
				placeholder="例如 192.168.1.135"
				confirm-type="done"
				@confirm="onAddManual"
			/>
			<button class="btn btn-outline" type="button" :disabled="adding" @click="onAddManual">
				{{ adding ? '连接中…' : '连接这台电脑' }}
			</button>
		</view>

		<view v-if="statusText" class="status">
			<text class="status-text">{{ statusText }}</text>
		</view>

		<view class="section">
			<view class="section-head">
				<text class="section-title">可用设备</text>
				<text class="section-meta">{{ devices.length }} 台</text>
			</view>

			<view v-if="!devices.length && !scanning" class="empty">
				<text class="empty-text">暂无设备。可先填电脑 IP，再点扫描或连接。</text>
			</view>

			<view v-else class="device-list">
				<view
					v-for="item in devices"
					:key="item.id"
					class="device-item"
					@click="openPeer(item)"
				>
					<view class="avatar">
						<image
							v-if="item.avatarDataUrl"
							class="avatar-img"
							:src="item.avatarDataUrl"
							mode="aspectFill"
						/>
						<text v-else class="avatar-fallback">{{ avatarLetter(item.name) }}</text>
					</view>
					<view class="device-main">
						<text class="device-name">{{ item.name }}</text>
						<text class="device-ip">{{ item.ip }}:{{ item.port }}</text>
					</view>
					<text class="device-arrow">›</text>
				</view>
			</view>
		</view>
	</view>
</template>

<script setup lang="ts">
	import { ref } from 'vue'
	import OfferInbox from '../../components/OfferInbox.vue'
	import {
		type LanDevice,
		fetchDeviceInfo,
		registerWithHost,
		scanLanDevices,
	} from '../../utils/lan'

	const devices = ref<LanDevice[]>([])
	const scanning = ref(false)
	const scanPct = ref(0)
	const manualIp = ref('')
	const adding = ref(false)
	const statusText = ref('')

	function toast(title: string) {
		statusText.value = title
		try {
			uni.showToast({ title, icon: 'none', duration: 2500 })
		} catch {}
	}

	function avatarLetter(name: string): string {
		const t = (name || '').trim()
		return t ? t.charAt(0).toUpperCase() : '?'
	}

	function upsertDevice(device: LanDevice) {
		const list = devices.value.slice()
		const idx = list.findIndex((d) => d.id === device.id || d.ip === device.ip)
		if (idx >= 0) list[idx] = device
		else list.push(device)
		list.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
		devices.value = list
	}

	async function onScan() {
		console.log('[yc] onScan click', manualIp.value)
		if (scanning.value) return
		scanning.value = true
		scanPct.value = 0
		statusText.value = '正在扫描…'
		try {
			const list = await scanLanDevices((done, total) => {
				scanPct.value = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
				statusText.value = `扫描中 ${scanPct.value}%`
			}, manualIp.value.trim())
			devices.value = list
			if (!list.length) toast('未发现设备，确认电脑已开局域网')
			else toast(`发现 ${list.length} 台设备`)
		} catch (e) {
			console.error('[yc] onScan error', e)
			toast(e instanceof Error ? e.message : '扫描失败')
		} finally {
			scanning.value = false
			scanPct.value = 0
		}
	}

	async function onAddManual() {
		console.log('[yc] onAddManual click', manualIp.value)
		const ip = manualIp.value.trim()
		if (!ip) {
			toast('请输入电脑 IP')
			return
		}
		if (adding.value) return
		adding.value = true
		statusText.value = `正在连接 ${ip}…`
		try {
			const device = await fetchDeviceInfo(ip, 5252, 4000)
			if (!device) {
				toast('连不上：确认电脑已开局域网')
				return
			}
			upsertDevice(device)
			toast(`已连接 ${device.name}`)
			openPeer(device)
		} catch (e) {
			console.error('[yc] onAddManual error', e)
			toast(e instanceof Error ? e.message : '连接失败')
		} finally {
			adding.value = false
		}
	}

	async function openPeer(device: LanDevice) {
		try {
			uni.setStorageSync('yc_peer', JSON.stringify(device))
		} catch {}
		try {
			await registerWithHost(device.ip, device.port || 5252, '手机')
			if (typeof window !== 'undefined') {
				;(window as any).__ycRefreshInbox?.()
			}
		} catch (e) {
			console.warn('registerWithHost failed', e)
		}
		uni.navigateTo({
			url: `/pages/peer/peer?ip=${device.ip}&port=${device.port}`,
		})
	}

	// 便于调试
	if (typeof window !== 'undefined') {
		;(window as any).__ycPage = {
			onScan,
			onAddManual,
			get manualIp() {
				return manualIp.value
			},
			set manualIp(v: string) {
				manualIp.value = v
			},
		}
	}
</script>

<style>
	.page {
		min-height: 100vh;
		padding: 24rpx 24rpx 48rpx;
		background: linear-gradient(180deg, #eef3ff 0%, #f5f6f8 42%, #f5f6f8 100%);
		box-sizing: border-box;
	}

	.hero {
		padding: 28rpx 8rpx 12rpx;
	}

	.hero-title {
		display: block;
		font-size: 44rpx;
		font-weight: 700;
		color: #1a1a1a;
		margin-bottom: 12rpx;
	}

	.hero-desc {
		display: block;
		font-size: 26rpx;
		color: rgba(0, 0, 0, 0.45);
		line-height: 1.5;
	}

	.toolbar {
		margin: 24rpx 0;
	}

	.card {
		background: #fff;
		border-radius: 20rpx;
		padding: 24rpx;
		margin-bottom: 20rpx;
		box-shadow: 0 8rpx 28rpx rgba(15, 40, 100, 0.06);
	}

	.btn {
		width: 100%;
		height: 88rpx;
		line-height: 88rpx;
		border-radius: 12rpx;
		font-size: 30rpx;
		font-weight: 600;
		border: none;
		padding: 0;
		margin: 0;
	}

	.btn::after {
		border: none;
	}

	.btn-primary {
		background: #0052d9;
		color: #fff;
	}

	.btn-outline {
		margin-top: 20rpx;
		background: #fff;
		color: #1a1a1a;
		border: 2rpx solid #dcdcdc !important;
	}

	.btn[disabled] {
		opacity: 0.6;
	}

	.ip-input {
		margin-top: 16rpx;
		height: 80rpx;
		padding: 0 24rpx;
		background: #f3f3f3;
		border-radius: 12rpx;
		font-size: 28rpx;
		color: #1a1a1a;
		width: 100%;
		box-sizing: border-box;
	}

	.status {
		padding: 8rpx 12rpx 20rpx;
	}

	.status-text {
		font-size: 24rpx;
		color: #0052d9;
	}

	.section-head {
		display: flex;
		flex-direction: row;
		align-items: center;
		justify-content: space-between;
		padding: 0 8rpx 16rpx;
	}

	.section-title {
		font-size: 30rpx;
		font-weight: 600;
		color: #1a1a1a;
	}

	.section-meta {
		font-size: 24rpx;
		color: rgba(0, 0, 0, 0.4);
	}

	.empty {
		padding: 40rpx 16rpx;
	}

	.empty-text {
		font-size: 26rpx;
		color: rgba(0, 0, 0, 0.4);
		line-height: 1.5;
	}

	.device-list {
		background: #fff;
		border-radius: 20rpx;
		overflow: hidden;
		box-shadow: 0 8rpx 28rpx rgba(15, 40, 100, 0.06);
	}

	.device-item {
		display: flex;
		flex-direction: row;
		align-items: center;
		padding: 24rpx;
		border-bottom: 1rpx solid #f0f0f0;
	}

	.avatar {
		width: 72rpx;
		height: 72rpx;
		border-radius: 50%;
		background: #d6e3ff;
		overflow: hidden;
		display: flex;
		align-items: center;
		justify-content: center;
		margin-right: 20rpx;
	}

	.avatar-img {
		width: 72rpx;
		height: 72rpx;
	}

	.avatar-fallback {
		font-size: 28rpx;
		font-weight: 600;
		color: #0052d9;
	}

	.device-main {
		flex: 1;
		min-width: 0;
	}

	.device-name {
		display: block;
		font-size: 30rpx;
		color: #1a1a1a;
		font-weight: 600;
		margin-bottom: 6rpx;
	}

	.device-ip {
		display: block;
		font-size: 24rpx;
		color: rgba(0, 0, 0, 0.45);
	}

	.device-arrow {
		font-size: 40rpx;
		color: rgba(0, 0, 0, 0.25);
		padding-left: 12rpx;
	}
</style>
