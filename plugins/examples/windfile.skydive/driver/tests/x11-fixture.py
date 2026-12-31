"""Self-authored isolated Xvfb GUI fixture. No user apps or accounts."""
import json,os,sys,random,tkinter as tk
from pathlib import Path
state=Path(sys.argv[1]); command=state.with_name(state.stem+'.command')
r=tk.Tk();r.title('Skydive Safe Fixture');r.geometry('500x320+50+60')
other=tk.Toplevel(r);other.title('Skydive Other Fixture');other.geometry('220x160+620+65')
clicked=0;dragged=0;scrolled=0;other_input=0;keyed=0
entry=tk.Entry(r,font=('TkDefaultFont',14));entry.place(x=40,y=105,width=400,height=45)
canvas=tk.Canvas(r,bg='#2168bc',highlightthickness=0);canvas.place(x=40,y=180,width=420,height=110)
patch=canvas.create_rectangle(30,30,105,80,fill='#f7da41',outline='')
animate=False; visual_tick=0; texture=None; texture_label=None; command_seq=0; last_command=None
def publish():
    out={'clicks':clicked,'text':entry.get(),'dragged':dragged,'scrolled':scrolled,'otherInput':other_input,'keyed':keyed,
      'target':r.title(),'button':[145,52],'entry':[180,125],'canvas':[150,235],'otherTitle':other.title(),'visualTick':visual_tick,'animating':animate,'commandSeq':command_seq,'lastCommand':last_command,'width':r.winfo_width(),'height':r.winfo_height(),'textureReady':texture is not None}
    tmp=state.with_suffix('.stage');tmp.write_text(json.dumps(out),encoding='utf-8');tmp.replace(state)
def click():
    global clicked;clicked+=1;publish()
def drag(event):
    global dragged;dragged+=1;publish()
def scroll(event):
    global scrolled;scrolled+=1;publish()
def foreign(event):
    global other_input;other_input+=1;publish()
def key(event):
    global keyed;keyed+=1;r.after(5,publish)
b=tk.Button(r,text='Click fixture',command=click);b.place(x=40,y=25,width=210,height=55)
tk.Label(other,text='Unselected sibling').pack(pady=20)
other.bind('<KeyPress>',foreign);other.bind('<Button>',foreign)
entry.bind('<KeyRelease>',key);canvas.bind('<B1-Motion>',drag);canvas.bind('<Button-4>',scroll);canvas.bind('<Button-5>',scroll)
r.update();r.focus_force();r.lift();r.update();publish()
def pulse():
    global visual_tick
    if animate:
        visual_tick+=1
        canvas.itemconfigure(patch,fill='#%06x'%((visual_tick*7919+0x33aa00)%0xffffff));publish()
    r.after(50,pulse)
def poll():
    global animate,visual_tick,texture,texture_label,command_seq,last_command
    try:
        if command.exists():
            c=command.read_text().strip();command.unlink()
            if c=='focus-other':other.lift();other.focus_force()
            if c=='focus-main':r.lift();r.focus_force()
            if c=='pointer-move':r.event_generate('<Motion>',x=35,y=30,warp=True);r.update()
            if c=='resize':r.geometry('520x330+50+60');r.update()
            if c=='video-size':r.geometry('1280x720+20+20');r.update()
            if c=='busy-image':
                # Deterministic high-entropy texture in the selected window;
                # large enough to stress encoding + JSON/base64 but below the
                # driver's 2MiB PNG ceiling. Generated only by this fixture.
                ww,hh=700,640
                pixels=random.Random(20261229).randbytes(ww*hh*3)
                texture=tk.PhotoImage(data=f'P6 {ww} {hh} 255\n'.encode()+pixels,format='PPM')
                texture_label=tk.Label(r,image=texture,borderwidth=0,highlightthickness=0)
                texture_label.place(x=520,y=32);r.update()
            if c=='animate':animate=True
            if c=='freeze':animate=False
            if c=='pixel-toggle':visual_tick+=1;canvas.itemconfigure(patch,fill='#aa1555' if visual_tick%2 else '#f7da41')
            if c=='quit':r.destroy();return
            last_command=c;command_seq+=1;r.update_idletasks();publish()
    finally:r.after(80,poll)
r.after(50,pulse);r.after(80,poll);r.mainloop()
