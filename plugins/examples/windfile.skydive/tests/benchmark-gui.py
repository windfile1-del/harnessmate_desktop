"""Synthetic, high-detail X11 benchmark GUI. It shows deterministic pixels, never accesses user data."""
import json, random, sys, tkinter as tk
from pathlib import Path
state=Path(sys.argv[1]); command=state.with_suffix('.command')
root=tk.Tk(); root.title('Skydive A/B Fixture'); root.geometry('1280x720+20+20')
other=tk.Toplevel(root); other.title('Skydive Unselected Fixture'); other.geometry('192x150+1390+20')
tk.Label(other,text='Do not operate').pack(pady=20)
clicks=visible=foreign=ready=0; mode='instant'; reset_gen=0; color_counter=0; pending=[]
status=tk.Canvas(root,highlightthickness=0,width=200,height=100);status.place(x=350,y=20)
indicator=status.create_rectangle(8,8,65,65,fill='#102030',outline='')
status_text=status.create_text(120,40,text='0',fill='#111111',font=('TkDefaultFont',15))
back=tk.Canvas(root,highlightthickness=0,bg='#182433');back.place(x=12,y=150,width=1256,height=555)
rng=random.Random(19023)
# Deterministic relatively high-entropy, uniformly sized mosaic plus dark editor rows.
for y in range(0,555,7):
    for x in range(0,1256,7):
        rgb=rng.randrange(0x111111,0xececec);back.create_rectangle(x,y,x+8,y+8,fill=f'#{rgb:06x}',outline='')
for i in range(14):
    y=12+i*24;back.create_rectangle(32,y,480,y+19,fill='#172533',outline='');back.create_text(42,y+9,text=f'{i:02d}  deterministic benchmark line {i*91:04d}',fill='#c3f0df',anchor='w')
# One independent animation region, not used to decide the button.
patch=back.create_rectangle(1064,420,1200,510,fill='#ffffff',outline='')
def color(n):return f'#{(0x102030+n*0x173d59)%0xffffff:06x}'
def publish():
    payload={'clicks':clicks,'visible':visible,'otherInput':foreign,'mode':mode,'reset':reset_gen,'indicator':color(visible),'animationTick':color_counter}
    stage=state.with_suffix('.stage');stage.write_text(json.dumps(payload));stage.replace(state)
def present(n,gen):
    global visible
    if gen!=reset_gen:return
    visible=n;status.itemconfigure(indicator,fill=color(n));status.itemconfigure(status_text,text=str(n));root.update_idletasks();publish()
def click():
    global clicks
    clicks+=1;publish()
    if mode=='instant' or mode=='animated':present(clicks,reset_gen)
    elif mode=='slow':root.after(175,present,clicks,reset_gen)
button=tk.Button(root,text='Click fixture',command=click);button.place(x=40,y=25,width=210,height=55)
def outside(e):
    global foreign;foreign+=1;publish()
other.bind('<Button>',outside);other.bind('<KeyPress>',outside)
def pulse():
    global color_counter
    if mode=='animated':
        color_counter+=1;back.itemconfigure(patch,fill=color(color_counter));publish()
    root.after(85,pulse)
def poll():
    global clicks,visible,foreign,mode,reset_gen,color_counter
    try:
        if command.exists():
            msg=command.read_text();command.unlink()
            if msg.startswith('reset:'):
                mode=msg.split(':',1)[1];reset_gen+=1;clicks=visible=foreign=color_counter=0
                back.itemconfigure(patch,fill='#ffffff');root.focus_force();root.lift();present(0,reset_gen)
            elif msg=='quit':root.destroy();return
    finally:root.after(25,poll)
root.update();root.focus_force();root.lift();root.update();publish();root.after(25,poll);root.after(85,pulse);root.mainloop()
