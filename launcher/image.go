// 插件进程没有图像库，由启动器把大图缩到模型可以接收的大小。
package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"image/draw"
	_ "image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"strconv"
)

const (
	maxSide   = 2000
	maxInput  = 64 << 20
	maxPixels = 100_000_000
)

// 从标准输入读取图片，首行输出类型，其后是图片内容。参数为允许的最大字节数。
func shrinkImage(args []string) error {
	invalid := errors.New("无法处理这张图片")
	if len(args) != 1 {
		return invalid
	}
	limit, err := strconv.Atoi(args[0])
	if err != nil || limit < 1 {
		return invalid
	}
	data, err := io.ReadAll(io.LimitReader(os.Stdin, maxInput+1))
	if err != nil || len(data) > maxInput {
		return invalid
	}
	mime, out, err := shrink(data, limit)
	if err != nil {
		return invalid
	}
	if _, err = io.WriteString(os.Stdout, mime+"\n"); err == nil {
		_, err = os.Stdout.Write(out)
	}
	return err
}

func shrink(data []byte, limit int) (string, []byte, error) {
	config, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return "", nil, err
	}
	if config.Width < 1 || config.Height < 1 || config.Width > maxPixels/config.Height {
		return "", nil, errors.New("size")
	}
	turn := 1
	if format == "jpeg" {
		turn = orientation(data)
	}
	if turn == 1 && len(data) <= limit && max(config.Width, config.Height) <= maxSide {
		return "image/" + format, data, nil
	}
	source, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return "", nil, err
	}
	picture := rotate(resize(source, maxSide), turn)
	if format != "jpeg" {
		// 截图和图表优先保持无损。
		var out bytes.Buffer
		if err = png.Encode(&out, picture); err != nil {
			return "", nil, err
		}
		if out.Len() <= limit {
			return "image/png", out.Bytes(), nil
		}
	}
	for {
		opaque := image.NewRGBA(picture.Bounds())
		draw.Draw(opaque, opaque.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
		draw.Draw(opaque, opaque.Bounds(), picture, image.Point{}, draw.Over)
		for _, quality := range []int{85, 70, 55, 40} {
			var out bytes.Buffer
			if err = jpeg.Encode(&out, opaque, &jpeg.Options{Quality: quality}); err != nil {
				return "", nil, err
			}
			if out.Len() <= limit {
				return "image/jpeg", out.Bytes(), nil
			}
		}
		side := max(picture.Bounds().Dx(), picture.Bounds().Dy()) * 3 / 4
		if side < 100 {
			return "", nil, errors.New("limit")
		}
		picture = resize(picture, side)
	}
}

// 缩小时取覆盖区域的平均值，文字不会出现断线。不放大。
func resize(source image.Image, side int) *image.RGBA {
	from := source.Bounds()
	w, h := from.Dx(), from.Dy()
	full := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(full, full.Bounds(), source, from.Min, draw.Src)
	long := max(w, h)
	if long <= side {
		return full
	}
	tw, th := max(1, w*side/long), max(1, h*side/long)
	out := image.NewRGBA(image.Rect(0, 0, tw, th))
	for y := range th {
		top, bottom := y*h/th, max((y+1)*h/th, y*h/th+1)
		for x := range tw {
			left, right := x*w/tw, max((x+1)*w/tw, x*w/tw+1)
			var sum [4]int
			for sy := top; sy < bottom; sy++ {
				row := full.Pix[sy*full.Stride+left*4 : sy*full.Stride+right*4]
				for i, v := range row {
					sum[i&3] += int(v)
				}
			}
			count := (bottom - top) * (right - left)
			at := out.PixOffset(x, y)
			for i, v := range sum {
				out.Pix[at+i] = uint8((v + count/2) / count)
			}
		}
	}
	return out
}

// 手机照片常以旋转标记代替真正的旋转，重新编码后标记会丢失。
func rotate(source *image.RGBA, turn int) *image.RGBA {
	if turn < 2 || turn > 8 {
		return source
	}
	w, h := source.Bounds().Dx(), source.Bounds().Dy()
	tw, th := w, h
	if turn >= 5 {
		tw, th = h, w
	}
	out := image.NewRGBA(image.Rect(0, 0, tw, th))
	for y := range h {
		for x := range w {
			tx, ty := x, y
			switch turn {
			case 2:
				tx = w - 1 - x
			case 3:
				tx, ty = w-1-x, h-1-y
			case 4:
				ty = h - 1 - y
			case 5:
				tx, ty = y, x
			case 6:
				tx, ty = h-1-y, x
			case 7:
				tx, ty = h-1-y, w-1-x
			case 8:
				tx, ty = y, w-1-x
			}
			copy(out.Pix[out.PixOffset(tx, ty):], source.Pix[source.PixOffset(x, y):][:4])
		}
	}
	return out
}

func orientation(data []byte) int {
	for at := 2; at+4 <= len(data) && data[at] == 0xFF; {
		marker, size := data[at+1], int(binary.BigEndian.Uint16(data[at+2:]))
		end := at + 2 + size
		if marker == 0xDA || size < 2 || end > len(data) {
			break
		}
		if body := data[at+4 : end]; marker == 0xE1 && len(body) > 14 && string(body[:6]) == "Exif\x00\x00" {
			return tiffOrientation(body[6:])
		}
		at = end
	}
	return 1
}

func tiffOrientation(tiff []byte) int {
	var order binary.ByteOrder = binary.BigEndian
	if string(tiff[:2]) == "II" {
		order = binary.LittleEndian
	}
	at := int64(order.Uint32(tiff[4:]))
	if at+2 > int64(len(tiff)) {
		return 1
	}
	count := int(order.Uint16(tiff[at:]))
	for i := range count {
		entry := at + 2 + int64(i)*12
		if entry+12 > int64(len(tiff)) {
			break
		}
		if order.Uint16(tiff[entry:]) == 0x0112 {
			if turn := int(order.Uint16(tiff[entry+8:])); turn >= 1 && turn <= 8 {
				return turn
			}
			break
		}
	}
	return 1
}
