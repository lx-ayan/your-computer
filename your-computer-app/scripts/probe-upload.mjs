import http from 'http'

const boundary = `----yc${Date.now()}`
const name = 'test-photo.jpg'
const file = Buffer.from('fake-image-bytes')
const chunks = [
  Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="filename"\r\n\r\n${name}\r\n`,
  ),
  Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="blob"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  ),
  file,
  Buffer.from(`\r\n--${boundary}--\r\n`),
]
const body = Buffer.concat(chunks)

const req = http.request(
  {
    host: '192.168.1.135',
    port: 5252,
    path: '/api/share',
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': body.length,
      'X-File-Name': encodeURIComponent(name),
      'X-From-Name': encodeURIComponent('手机'),
    },
    timeout: 8000,
  },
  (res) => {
    let d = ''
    res.on('data', (c) => (d += c))
    res.on('end', () => console.log('status', res.statusCode, d))
  },
)

req.on('timeout', () => {
  console.log('WAITING_ACCEPT_DIALOG')
  req.destroy()
})
req.on('error', (e) => console.log('err', e.message))
req.write(body)
req.end()
