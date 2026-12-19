import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveStageProfile } from '../src/utils/device-stage.js'

// 手机尺寸（1080x2400）：未显式给 deviceType 时会被 mobile 策略命中，
// 用它验证「显式类型优先于尺寸推断」。
const PHONE_META = { serial: 'cdp:127.0.0.1:9333', size: '1080x2400' }

function assertMiniappStage(profile, message) {
  assert.equal(profile.label, '小程序', message)
  assert.equal(profile.orientation, 'portrait', message)
  assert.equal(profile.maxWidthVw, 38, message)
  assert.equal(profile.minWidthPx, 260, message)
}

test('resolveStageProfile：miniprogram 归入小程序档（设备层自报平台）', () => {
  const profile = resolveStageProfile(PHONE_META, 'miniprogram')
  assertMiniappStage(profile, 'miniprogram 必须走小程序档，不得落到手机档')
  assert.equal(profile.aspect, 1080 / 2400)
})

test('resolveStageProfile：wmpf 归入小程序档', () => {
  const profile = resolveStageProfile(PHONE_META, 'wmpf')
  assertMiniappStage(profile, 'wmpf 必须走小程序档')
  assert.equal(profile.aspect, 1080 / 2400)
})

test('resolveStageProfile：miniapp 保留兼容（旧 run.json 的历史词汇）', () => {
  const profile = resolveStageProfile(PHONE_META, 'miniapp')
  assertMiniappStage(profile, 'miniapp 是旧 run.json 词汇，必须继续可用')
  assert.equal(profile.aspect, 1080 / 2400)
})

test('resolveStageProfile：小程序无 size 时按竖屏默认比例兜底', () => {
  const profile = resolveStageProfile({ serial: 'x', size: null }, 'miniprogram')
  assertMiniappStage(profile, '无尺寸时小程序档仍应给出可用形状')
  assert.equal(profile.aspect, 9 / 19.5)
})

test('resolveStageProfile：desktop 走桌面档', () => {
  const profile = resolveStageProfile({ size: '1920x1080' }, 'desktop')
  assert.equal(profile.label, '桌面')
  assert.equal(profile.orientation, 'landscape')
  assert.equal(profile.maxWidthVw, 52)
  assert.equal(profile.minWidthPx, 400)
  assert.equal(profile.aspect, 1920 / 1080)
})

test('resolveStageProfile：desktop 无 size 时用 1920x1080 默认尺寸', () => {
  const profile = resolveStageProfile({}, 'desktop')
  assert.equal(profile.label, '桌面')
  assert.equal(profile.aspect, 1920 / 1080)
})

test('resolveStageProfile：未知/空 deviceType 按尺寸推断', () => {
  const portrait = resolveStageProfile(PHONE_META, 'ios')
  assert.equal(portrait.label, '手机')
  assert.equal(portrait.orientation, 'portrait')

  const landscape = resolveStageProfile({ size: '1280x800' }, 'unknown-type')
  assert.equal(landscape.label, '桌面')
  assert.equal(landscape.orientation, 'landscape')
})

test('resolveStageProfile：无尺寸且无法识别时按竖屏兜底', () => {
  for (const deviceType of [undefined, null, '']) {
    const profile = resolveStageProfile({ size: 'bad-size' }, deviceType)
    assert.equal(profile.label, '未知设备', `deviceType=${String(deviceType)} 应走兜底档`)
    assert.equal(profile.orientation, 'portrait')
    assert.equal(profile.aspect, 9 / 19.5)
  }
})
