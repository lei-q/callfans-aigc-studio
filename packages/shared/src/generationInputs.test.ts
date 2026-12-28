import { describe, expect, it } from 'vitest';
import { imagePrompt, imageSizeOf, planVideoRefs, ratioLabel, VIDEO_RATIOS } from './index';

describe('生成参数', () => {
  it('界面控制出图数量，提示词里保留主体和明确的拼图要求', () => {
    expect(imagePrompt('生成四张图')).toEqual({ requestedCount: 4, collage: false, prompt: '生成一幅完整的独立画面' });
    expect(imagePrompt('生成四张咖啡海报，不要四宫格')).toEqual({ requestedCount: 4, collage: false, prompt: '咖啡海报，不要四宫格' });
    expect(imagePrompt('Create four photos of a cat').prompt).toBe('a cat');
    expect(imagePrompt('画四张桌子').prompt).toBe('画四张桌子');
    expect(imagePrompt('做一个四宫格分镜').collage).toBe(true);
  });

  it('清理句中和句尾的出图数量，保留画面里的数量和布局描述', () => {
    expect(imagePrompt('咖啡杯，帮我生成四张图')).toEqual({ requestedCount: 4, collage: false, prompt: '咖啡杯' });
    expect(imagePrompt('咖啡杯，帮我生成四张图，白底，不要四宫格')).toEqual({
      requestedCount: 4,
      collage: false,
      prompt: '咖啡杯，白底，不要四宫格',
    });
    expect(imagePrompt('桌子，帮我生成四张图，墙上挂着四张照片').prompt).toBe('桌子，墙上挂着四张照片');
    expect(imagePrompt('咖啡杯，生成两张四宫格图，白底')).toEqual({ requestedCount: 2, collage: true, prompt: '咖啡杯，四宫格图，白底' });
    expect(imagePrompt('白底咖啡杯，请出4张').prompt).toBe('白底咖啡杯');
    expect(imagePrompt('A cat, please create four photos. Soft light.').prompt).toBe('A cat. Soft light');
    expect(imagePrompt('咖啡杯，四张照片挂在墙上')).toEqual({ requestedCount: undefined, collage: false, prompt: '咖啡杯，四张照片挂在墙上' });
    expect(imagePrompt('生成四张 3.5D 咖啡海报').prompt).toBe('3.5D 咖啡海报');
  });

  it('图像和视频都包含 3:4 与 4:3', () => {
    expect(imageSizeOf('3:4', '2k')).toBe('1536x2048');
    expect(imageSizeOf('4:3', '2k')).toBe('2048x1536');
    expect(VIDEO_RATIOS.map(([ratio]) => ratio)).toEqual(expect.arrayContaining(['3:4', '4:3']));
    expect(ratioLabel(1, 100 / 120)).toBe('6:5');
  });

  it('按所选模型和参考方式检查所有素材，首尾帧由拖动后的顺序决定', () => {
    const a = { src: 'a.png', w: 0.6, kind: 'image' as const };
    const b = { src: 'b.png', w: 0.6, kind: 'image' as const };
    const video = { src: 'sample.mp4', w: 0.6, kind: 'video' as const };
    const seedance = { id: 'doubao-seedance-2-0' };
    expect(planVideoRefs([b, a], { videoRefMode: 'frames' }, seedance).items).toEqual([
      { ref: b, role: 'first_frame' }, { ref: a, role: 'last_frame' },
    ]);
    expect(planVideoRefs([a, b, video], {}, seedance).items.map(({ role }) => role)).toEqual(['reference_image', 'reference_image', 'reference_video']);
    expect(planVideoRefs([a, video], { videoRefMode: 'frames' }, seedance).error).toContain('只接收图片');
    expect(planVideoRefs([a, b], {}, { id: 'wan2.7-r2v' }).mode).toBe('reference');
    expect(planVideoRefs([a, b], {}, { id: 'wan2.6-i2v' }).error).toContain('最多接收 1 张');
    expect(planVideoRefs([a, video], { firstFrame: false }, seedance).items).toEqual([]);
  });
});
