"""生成通知区域图标（临时的，以后由设计替换）：一个显示器的轮廓。
   tray-idle-dark.ico   平时，深色任务栏：白色图形
   tray-idle-light.ico  平时，浅色任务栏：深灰图形
   tray-active.ico      有人正在远程控制：强调蓝 #0068D6 圆角底、白色图形
每个文件含 16、20、24、32、40、48 像素六个尺寸（32 位 BMP）。用法：python3 make-tray-icons.py
"""
import struct

SIZES = [16, 20, 24, 32, 40, 48]


def draw(n, fg, bg):
    px = [[(0, 0, 0, 0)] * n for _ in range(n)]
    s = n / 16.0
    if bg:
        r = 3 * s
        for y in range(n):
            for x in range(n):
                cx = min(max(x + 0.5, r), n - r)
                cy = min(max(y + 0.5, r), n - r)
                if (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r * r:
                    px[y][x] = bg
    def rect(x0, y0, x1, y1):
        for y in range(int(round(y0 * s)), int(round(y1 * s))):
            for x in range(int(round(x0 * s)), int(round(x1 * s))):
                if 0 <= x < n and 0 <= y < n:
                    px[y][x] = fg
    t = 1.25 if n < 24 else 1.0  # 线宽（以 16 像素为单位）
    # 屏幕外框
    rect(2, 3, 14, 3 + t)
    rect(2, 10.5 - t, 14, 10.5)
    rect(2, 3, 2 + t, 10.5)
    rect(14 - t, 3, 14, 10.5)
    # 支架和底座
    rect(7.25, 10.5, 8.75, 12.5)
    rect(5, 12.5, 11, 12.5 + t)
    return px


def bmp(px):
    n = len(px)
    head = struct.pack('<IiiHHIIiiII', 40, n, n * 2, 1, 32, 0, 0, 0, 0, 0, 0)
    body = b''.join(struct.pack('BBBB', b, g, r, a) for row in reversed(px) for (r, g, b, a) in row)
    mask_row = ((n + 31) // 32) * 4
    mask = b'\0' * (mask_row * n)
    return head + body + mask


def ico(fg, bg, path):
    images = [bmp(draw(n, fg, bg)) for n in SIZES]
    out = struct.pack('<HHH', 0, 1, len(images))
    offset = 6 + 16 * len(images)
    for n, data in zip(SIZES, images):
        out += struct.pack('<BBBBHHII', n % 256, n % 256, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
    out += b''.join(images)
    open(path, 'wb').write(out)


WHITE = (255, 255, 255, 255)
DARK = (32, 32, 32, 255)
BLUE = (0x00, 0x68, 0xD6, 255)
ico(WHITE, None, 'tray-idle-dark.ico')
ico(DARK, None, 'tray-idle-light.ico')
ico(WHITE, BLUE, 'tray-active.ico')
