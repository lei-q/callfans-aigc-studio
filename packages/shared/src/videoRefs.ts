import type { JobParams, ModelInfo, RefInput } from './types';

export const MAX_VIDEO_JOB_REFS = 12;
export const VIDEO_REF_FILE_LIMIT = 20 * 1024 * 1024;

type VideoModel = Pick<ModelInfo, 'id' | 'upstream'>;
export type VideoRefRole = 'first_frame' | 'last_frame' | 'reference_image' | 'reference_video';

export function videoRefProfile(model?: VideoModel) {
  const id = (model?.upstream || model?.id || '').toLowerCase();
  if (/(?:^|:)g-vid-/.test(id)) return { family: 'mock', frames: 2, images: 9, videos: 3, total: 12 } as const;
  if (/seedance|dreamina/.test(id)) {
    if (/(?:seedance|dreamina)[-_. ]*[23](?:[-_. ]|$)/.test(id)) {
      return { family: 'seedance', frames: 2, images: 9, videos: 3, total: 12 } as const;
    }
    return { family: 'seedance', frames: /1[-_.]5|lite[-_]i2v/.test(id) ? 2 : 1, images: 0, videos: 0, total: 0 } as const;
  }
  if (/wan(?:\d|[-_.])|happywan/.test(id)) {
    if (/wan[-_.]?3|happywan/.test(id)) return { family: 'wan', frames: 2, images: 9, videos: 3, total: 12 } as const;
    if (id.includes('r2v')) {
      const limit = /2[-._]6/.test(id) ? 3 : 5;
      return { family: 'wan', frames: 0, images: limit, videos: limit, total: limit } as const;
    }
    const frames = /kf2v|2[-._]7.*i2v/.test(id) ? 2 : id.includes('t2v') ? 0 : 1;
    return { family: 'wan', frames, images: 0, videos: 0, total: 0 } as const;
  }
  return { family: 'generic', frames: 1, images: 0, videos: 0, total: 0 } as const;
}

export function planVideoRefs(refs: RefInput[], params: Pick<JobParams, 'firstFrame' | 'videoRefMode'>, model?: VideoModel) {
  const profile = videoRefProfile(model);
  const videos = refs.filter((ref) => ref.kind === 'video').length;
  const images = refs.length - videos;
  const mode = params.videoRefMode ?? (videos || !profile.frames || (params.firstFrame === false && profile.images) ? 'reference' : 'frames');
  const active = params.firstFrame === false && !params.videoRefMode ? [] : refs;
  let error = '';
  if (active.length && mode === 'frames') {
    if (!profile.frames) error = '当前模型不支持首尾帧模式，请切换到多素材参考';
    else if (videos) error = '首尾帧模式只接收图片，请切换到多素材参考';
    else if (images > profile.frames) error = `当前模型的首尾帧模式最多接收 ${profile.frames} 张图`;
  } else if (active.length) {
    if (!profile.total) error = '当前模型不支持多素材参考，请选择支持此模式的 Seedance 或 Wan 模型';
    else if (images > profile.images || videos > profile.videos || refs.length > profile.total) {
      error = `当前模型最多 ${profile.images} 张图、${profile.videos} 段视频，合计最多 ${profile.total} 项`;
    }
  }
  const items = active.map((ref, index): { ref: RefInput; role: VideoRefRole } => ({
    ref,
    role: mode === 'frames' ? (index === 0 ? 'first_frame' : 'last_frame') : ref.kind === 'video' ? 'reference_video' : 'reference_image',
  }));
  return { mode, profile, items, error };
}
