import bpy, math, sys, os
from mathutils import Vector
from math import radians
args=sys.argv[sys.argv.index('--')+1:]
mode=args[0]; n=int(args[1]); samples=int(args[2]); angle=float(args[3]); filepath=args[4]
bpy.ops.wm.read_factory_settings(use_empty=True)
sc=bpy.context.scene
sc.render.engine='CYCLES'
sc.cycles.samples=samples
sc.cycles.use_denoising=False
sc.cycles.max_bounces=6
sc.cycles.diffuse_bounces=3
sc.cycles.glossy_bounces=4
sc.world=bpy.data.worlds.new('Studio sky')
sc.world.use_nodes=True
worldbg=sc.world.node_tree.nodes.get('Background')
worldbg.inputs[0].default_value=(.82,.88,1,1)
worldbg.inputs[1].default_value=.35
sc.render.film_transparent=True
sc.render.resolution_x=n
sc.render.resolution_y=n
sc.render.resolution_percentage=100
sc.render.image_settings.file_format='PNG'
sc.render.image_settings.color_mode='RGBA'
sc.view_settings.view_transform='Khronos PBR Neutral'
sc.view_settings.exposure=-.16
def linear(x):
 x=x/255
 return x/12.92 if x<=.04045 else ((x+.055)/1.055)**2.4
def color(code):
 return tuple(linear(int(code[i:i+2],16)) for i in [0,2,4])+(1,)
def polymer(name,srgb):
 m=bpy.data.materials.new(name)
 m.use_nodes=True
 nt=m.node_tree
 b=nt.nodes.get('Principled BSDF')
 b.inputs['Base Color'].default_value=color(srgb)
 b.inputs['Roughness'].default_value=.30
 b.inputs['Metallic'].default_value=.055
 b.inputs['IOR'].default_value=1.46
 b.inputs['Coat Weight'].default_value=.31
 b.inputs['Coat Roughness'].default_value=.2
 return m
palette=dict(B='1546FF',b='0063FF',C='00D0FF',c='00ACFF',T='00F0D8',G='00EF89',g='59E135',Y='FFDA00',O='FF8400',R='FF252B',r='FF4C13',P='FF268F',p='FF49BB',M='D327F4',V='8E37FF',v='6327F5',W='FDFDFD',K='0C0D17')
material={k:polymer(k,v) for k,v in palette.items()}
def cube(loc,mat,size=.978,bevel=.062):
 bpy.ops.mesh.primitive_cube_add(size=size,location=loc)
 ob=bpy.context.object
 ob.data.materials.append(material[mat])
 m=ob.modifiers.new('Rim','BEVEL');m.width=bevel;m.segments=5;m.harden_normals=True
 wn=ob.modifiers.new('Normals','WEIGHTED_NORMAL');wn.keep_sharp=True
 return ob
target=(0,0,0)
scale=13.2
# Pixel stencils for the sculptures
shapes={
'p':['BBBvvMPP.', 'BBbvVMPPP','Bbb....pR','bcc....RR','CcC....OO','CCTGGYYOO','TTTGGYYY.','TTG......','GGG......','GGG......'],
'heart':['.PPP...PPP.','PRRRR.PRRRP','RpWWRRRRRRR','RpWRRRRRRRR','RRRRRRRRRRR','.RRRRRRRRR.','..RRRRRRR..','...RRRRR...','....RRR....','.....R.....'],
'bot':['..C.......C..','...C.....C...','..CCCCCCCCC..','.CCCCCCCCCCC.','CCCCKWCCWKKCC'.replace('CKWCCWKK','CWKCCCWK'),'c.CCCCCCCCC.c','b.CC.....CC.b','b.CCCCCCCCC.b','b..b.....b..b','..bb.....bb..'],
'flower':['....OOO....','...OYYYO...','...OYYYO...', '.OOYYYYYOO.','OYYWKKKYYYO','OYYKKKKKYYO','OYYYKKKYYYO','.OOYYYYYOO.','...OYYYO...','....OG.....','..gg.G.GG..','...gGGGG...','.....G.....']
}
shapes['heart']=['.PPP...PPP.','PRRRR.PRRRP','RpWWRRRRRRR','RpWRRRRRRRR','RRRRRRRRRRR','.RRRRRRRRR.','..RRRRRRR..','...RRRRR...','....RRR....','.....R.....']
shapes['bot']=['..T.....T..','...T...T...','..CCCCCCC..','.CCCCCCCCC.', 'CCCKCCCKCCC','c.CCCCCCC.c', 'b.CCCCCCC.b','b.c.....c.b','...bb.bb...']
shapes['flower']=['....ppp....','...ppppp...','...ppppp...','.pppYYYppp.', 'pppYYYYYppp','pppYYYYYppp','.pppYYYppp.','...ppppp...','...ppppp...', '....pGp....','..gg.G.GG..','...gGGGG...','.....G.....']
if mode in shapes:
 blks=shapes[mode]; w=len(blks[0]);h=len(blks)
 scale={'heart':14.4,'flower':15,'bot':14,'p':13.15}[mode]
 target=(0,0,.33 if mode=='p' else 0)
 for j,row in enumerate(blks):
  for i,s in enumerate(row):
   if s=='.':continue
   for k in range(2):
    space=0
    if mode=='p' and k==0: space={(0,2):.28,(5,0):.08,(8,4):.33,(3,6):.2,(1,9):.12,(7,2):.10}.get((i,j),0)
    if mode=='heart' and k==0 and s=='W':space=.08
    if mode=='bot' and k==0 and s in 'T':space=.06
    if mode=='flower' and k==0 and s=='Y':space=.38
    cube((i-(w-1)/2,k-.5-space,(h-1)/2-j),s)
elif mode=='sol':
 scale=16
 for j,row in enumerate(['..TTTTTTTTTT','.TTTTTTTTTT.','TTTTTTTTTT..','............','CCCCCCCCCC..','.BBBBBBBBBB.','..BBBBBBBBBB','............','..vvvvvvvvvv','.VVVVVVVVVV.','VVVVVVVVVV..']):
  for i,s in enumerate(row):
   if s=='.':continue
   for k in range(2):cube((i-5.5,k-.5,5-j),s)
elif mode=='block':
 scale=1.9;cube((0,0,0),args[5])
elif mode=='pointer':
 scale=19
 rows=['K...........', 'KK..........','KWK.........','KWWK........','KWWWK.......','KWWWWK......','KWWWWWK.....','KWWWWWWK....','KWWWWWWWK...','KWWWWWWWWK..','KWWWWWWWWWK.','KWWWWWWKKKKK','KWWWKWWK....','KWWKKKWWK...','KWK..KWWK...','KK....KWWK..','K.....KWWK..','.......KK...']
 for j,row in enumerate(rows):
  for i,s in enumerate(row):
   if s=='.':continue
   cube((i-5.5,0 if s=='K' else -.16,8.5-j),s,.999,.022)
def orient(obj,goal):
 obj.rotation_euler=(Vector(goal)-obj.location).to_track_quat('-Z','Y').to_euler()
bpy.ops.object.camera_add(location=(angle,-22,9.5 if mode!='pointer' else 1))
cam=bpy.context.object
cam.data.type='ORTHO';cam.data.ortho_scale=scale
orient(cam,target); sc.camera=cam
def light(pos,r,power,r2,goal=(0,0,0),tint=(1,1,1)):
 bpy.ops.object.light_add(type='AREA',location=pos)
 l=bpy.context.object;l.data.shape='RECTANGLE';l.data.size=r;l.data.size_y=r2;l.data.energy=power;l.data.color=tint;orient(l,goal)
light((-5,-9,14),10,1550,8)
light((9,-3,6),3,370,12,tint=(.93,.96,1))
light((3,4,9),9,1650,2)
light((-11,-2,4),1.2,280,10)
light((-2,-14,-2),10,290,8)
sc.render.filepath=filepath
bpy.ops.render.render(write_still=True)
