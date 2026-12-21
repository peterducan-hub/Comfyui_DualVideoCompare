# Dual Video Compare for ComfyUI

Node to compare 2 videos with slider.
At this point pretty random collection of utility, model optimization and QoL nodes, while keeping dependencies at minimum.

Update 22-12-2026

- Each side has its own frame rate: `fps_1` for video 1 / `frames_1`, `fps_2` for video 2 / `frames_2`.
- IMAGE batches are encoded at that side's fps. Path-only videos keep the fps and audio already in the file.
- Playback stays aligned on clip time, so a 24 fps clip and a 60 fps clip can be compared at the same moment.
- The old `fps` widget is kept as a fallback for saved workflows. Set `fps_1` or `fps_2` to 0 to use it.

Update 14-11-2026

- Bug´s Fix
- Loading the videos preview´s speed up increase, now much faster using GPU.

Documentation is mostly in the node descriptions and tooltips. Set `fps_1` and `fps_2` to the real frame rate of each IMAGE batch, then queue the node again.

# Installation
1. Clone this repo into `custom_nodes` folder.
2. Restart ComfyUI,

<img src="preview/dualvideopreview.jpeg"/> 

<img src="preview/video_compare.gif"/> 
