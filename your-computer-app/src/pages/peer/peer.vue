<template>
	<view class="page">
		<OfferInbox :host-ip="peerIp" :host-port="peerPort" />
		<view class="hero card">
			<text class="name">{{ peerName }}</text>
			<text class="meta">{{ peerIp }}:{{ peerPort }}</text>
			<text class="inbox-hint">已开启收件监听，电脑投送时会弹窗确认</text>
		</view>

		<view class="actions">
			<button class="btn btn-primary" type="button" :disabled="uploading" @click="onUpload">
				{{ uploading ? '上传中…' : '上传到电脑 .share' }}
			</button>
			<button class="btn btn-outline" type="button" :disabled="loading" @click="loadFiles">
				{{ loading ? '刷新中…' : '刷新文件列表' }}
			</button>
		</view>

		<view v-if="statusText" class="status">
			<text class="status-text">{{ statusText }}</text>
		</view>

		<view class="section">
			<view class="section-head">
				<text class="section-title">电脑共享文件</text>
				<text class="section-meta">{{ files.length }} 个</text>
			</view>

			<view v-if="loading && !files.length" class="empty">
				<text class="empty-text">加载中…</text>
			</view>
			<view v-else-if="!files.length" class="empty">
				<text class="empty-text">暂无文件，可从手机上传</text>
			</view>

			<view v-else class="file-list">
				<view v-for="item in files" :key="item.name" class="file-item">
					<view class="file-main">
						<text class="file-name">{{ item.name }}</text>
						<text class="file-meta">{{ fileDesc(item) }}</text>
					</view>
					<button
						v-if="!item.isDir"
						class="link-btn"
						type="button"
						:disabled="downloadingName === item.name"
						@click="onDownload(item)"
					>
						{{ downloadingName === item.name ? '下载中' : '下载' }}
					</button>
				</view>
			</view>
		</view>
	</view>
</template>

<script setup lang="ts">
	import { ref } from 'vue'
	import { onLoad, onPullDownRefresh } from '@dcloudio/uni-app'
	import OfferInbox from '../../components/OfferInbox.vue'
	import {
		type ShareFileItem,
		downloadShareFile,
		formatBytes,
		listShareFiles,
		registerWithHost,
		uploadShareFile,
	} from '../../utils/lan'

	type PickedFile = { path: string; name: string }

	const peerIp = ref('')
	const peerPort = ref(5252)
	const peerName = ref('电脑')
	const files = ref<ShareFileItem[]>([])
	const loading = ref(false)
	const uploading = ref(false)
	const downloadingName = ref('')
	const statusText = ref('')

	function toast(title: string) {
		statusText.value = title
		uni.showToast({ title, icon: 'none', duration: 2500 })
	}

	function fileDesc(item: ShareFileItem): string {
		if (item.isDir) return '文件夹'
		return formatBytes(item.size || 0)
	}

	async function loadFiles() {
		if (!peerIp.value) return
		loading.value = true
		statusText.value = '加载文件列表…'
		try {
			files.value = await listShareFiles(peerIp.value, peerPort.value)
			statusText.value = `共 ${files.value.length} 个文件`
		} catch (e) {
			toast(e instanceof Error ? e.message : '加载失败')
		} finally {
			loading.value = false
		}
	}

	function pickFiles(): Promise<PickedFile[]> {
		return new Promise((resolve, reject) => {
			const onFail = (err: { errMsg?: string }) => {
				reject(new Error(err.errMsg || '未选择文件'))
			}
			const fromImages = () => {
				uni.chooseImage({
					count: 5,
					success: (res) => {
						const paths = res.tempFilePaths || []
						const stamp = Date.now()
						resolve(
							paths.map((p, i) => {
								const extMatch = p.match(/\.([a-zA-Z0-9]{1,8})(?:\?|$)/)
								const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : '.jpg'
								return {
									path: p,
									name: `IMG_${stamp}_${i + 1}${ext}`,
								}
							}),
						)
					},
					fail: onFail,
				})
			}
			const chooseFileApi = (uni as any).chooseFile || (uni as any).chooseMessageFile
			if (typeof chooseFileApi === 'function') {
				chooseFileApi({
					count: 5,
					type: 'all',
					success: (res: any) => {
						const stamp = Date.now()
						const list = (res.tempFiles || [])
							.map((f: any, i: number) => {
								const path = f.path || f.tempFilePath || ''
								let name = (f.name || '').trim()
								if (!name || name === 'blob' || name === 'file') {
									const extMatch = path.match(/\.([a-zA-Z0-9]{1,8})(?:\?|$)/)
									const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : ''
									name = `FILE_${stamp}_${i + 1}${ext || '.bin'}`
								}
								return { path, name }
							})
							.filter((f: PickedFile) => !!f.path)
						if (!list.length) {
							fromImages()
							return
						}
						resolve(list)
					},
					fail: () => fromImages(),
				})
				return
			}
			fromImages()
		})
	}

	async function onUpload() {
		if (uploading.value || !peerIp.value) return
		let picked: PickedFile[] = []
		try {
			picked = await pickFiles()
		} catch {
			return
		}
		if (!picked.length) return

		uploading.value = true
		let ok = 0
		try {
			for (const file of picked) {
				statusText.value = `等待电脑确认接收：${file.name}`
				await uploadShareFile(peerIp.value, file.path, file.name, peerPort.value)
				ok += 1
			}
			toast(`对方已接收 ${ok} 个文件`)
			await loadFiles()
		} catch (e) {
			toast(e instanceof Error ? e.message : '上传失败')
		} finally {
			uploading.value = false
		}
	}

	async function onDownload(item: ShareFileItem) {
		if (item.isDir || downloadingName.value) return
		downloadingName.value = item.name
		statusText.value = `正在下载 ${item.name}`
		try {
			await downloadShareFile(peerIp.value, item.name, peerPort.value)
			toast('下载完成')
		} catch (e) {
			toast(e instanceof Error ? e.message : '下载失败')
		} finally {
			downloadingName.value = ''
		}
	}

	onLoad((query: Record<string, string | undefined> = {}) => {
		let fromStore: { ip?: string; port?: number; name?: string } | null = null
		try {
			const raw = uni.getStorageSync('yc_peer')
			if (raw) fromStore = typeof raw === 'string' ? JSON.parse(raw) : raw
		} catch {}

		peerIp.value = (query.ip || fromStore?.ip || '').trim()
		peerPort.value = Number(query.port || fromStore?.port || 5252) || 5252
		peerName.value = (fromStore?.name || query.name || '电脑').trim()
		if (!peerIp.value) {
			toast('缺少设备 IP')
			return
		}
		void registerWithHost(peerIp.value, peerPort.value, '手机')
			.then(() => {
				if (typeof window !== 'undefined') {
					;(window as any).__ycRefreshInbox?.()
				}
			})
			.catch((e) => console.warn('registerWithHost failed', e))
		loadFiles()
	})

	onPullDownRefresh(async () => {
		await loadFiles()
		uni.stopPullDownRefresh()
	})
</script>

<style>
	.page {
		min-height: 100vh;
		padding: 24rpx 24rpx 48rpx;
		background: #f5f6f8;
		box-sizing: border-box;
	}

	.card {
		background: #fff;
		border-radius: 20rpx;
		padding: 28rpx 24rpx;
		box-shadow: 0 8rpx 28rpx rgba(15, 40, 100, 0.06);
	}

	.hero .name {
		display: block;
		font-size: 36rpx;
		font-weight: 700;
		color: #1a1a1a;
		margin-bottom: 8rpx;
	}

	.hero .meta {
		display: block;
		font-size: 26rpx;
		color: rgba(0, 0, 0, 0.45);
	}

	.inbox-hint {
		display: block;
		margin-top: 12rpx;
		font-size: 22rpx;
		color: #34c759;
	}

	.actions {
		margin: 24rpx 0 16rpx;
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
		margin: 0 0 16rpx;
	}

	.btn::after {
		border: none;
	}

	.btn-primary {
		background: #0052d9;
		color: #fff;
	}

	.btn-outline {
		background: #fff;
		color: #1a1a1a;
		border: 2rpx solid #dcdcdc !important;
	}

	.btn[disabled] {
		opacity: 0.6;
	}

	.status {
		padding: 0 8rpx 16rpx;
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
		padding: 32rpx 12rpx;
	}

	.empty-text {
		font-size: 26rpx;
		color: rgba(0, 0, 0, 0.4);
	}

	.file-list {
		background: #fff;
		border-radius: 20rpx;
		overflow: hidden;
		box-shadow: 0 8rpx 28rpx rgba(15, 40, 100, 0.06);
	}

	.file-item {
		display: flex;
		flex-direction: row;
		align-items: center;
		padding: 24rpx;
		border-bottom: 1rpx solid #f0f0f0;
	}

	.file-main {
		flex: 1;
		min-width: 0;
	}

	.file-name {
		display: block;
		font-size: 28rpx;
		color: #1a1a1a;
		margin-bottom: 6rpx;
		word-break: break-all;
	}

	.file-meta {
		display: block;
		font-size: 24rpx;
		color: rgba(0, 0, 0, 0.4);
	}

	.link-btn {
		background: transparent;
		border: none;
		color: #0052d9;
		font-size: 28rpx;
		padding: 0 8rpx;
		margin: 0;
		line-height: 1.2;
	}

	.link-btn::after {
		border: none;
	}
</style>
