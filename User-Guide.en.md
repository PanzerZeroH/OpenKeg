# OpenKeg User Guide

Windows version 1.0.3

## Start and connect

### Launch OpenKeg

1. Put OpenKeg in a folder you can write to. Double-click **Start.cmd** to open OpenKeg in your default browser. The GM and each player (PL) need to launch their own copy on their computer.
2. If the browser doesn't open automatically, paste the full address from the launcher window into Edge, Chrome, or Firefox. This address is for your own use.
3. Choose your language at the bottom right of the home screen and check that the correct version number appears below the language menu. After entering a room, you can also check the last line of **Settings** on the left. OpenKeg remembers your language on your computer.

### Host or join a room

1. As GM, select **Host a Room as GM**. Enter a password using English letters, digits, or symbols, with no spaces. You can also select **Generate secure password**. Once the room is ready, select **Copy full connection code**, share the code and password privately with invited players, then select **Enter room**. Each room holds up to eight players.
2. As a player, select **Join a Room as Player**. Paste the full connection code for this session, enter the password, and fill in the name you want displayed in the room. Then select **Join a Room as Player** to connect.
3. In the room, open **Participants** on the left to see who's online. The GM can also copy the connection code there. Players who leave or disconnect need to join again. The room treats each rejoin as a new player joining with fresh in-room settings.
4. At the end of the session, the GM selects **Close room** to disconnect everyone. Players can also select **Leave room**. To quit OpenKeg, return to the home screen and select **Stop local service**, or type **q** in the launcher window and press **Enter**.

### If a player can't join

1. Check that both sides are using the same version and that the player has the full connection code and password for the current room. If you can test on the same local network, have one player try joining there first.
2. For play across networks, ask a player at another location to try joining. OpenKeg connects directly, so the GM's network must accept incoming connections. Players who only have IPv4 need a reachable IPv4 endpoint from the GM. If joining works only on the local network, expand **Connection help** on the host screen and follow its router and firewall checks. If you select **Allow this room through the firewall…**, read the Windows confirmation before proceeding.
3. If the GM has manually configured an incoming connection on the router, enter the matching public address and ports in **Connection help** before hosting. To change the endpoint or password, save your progress, close the room, then host again and share the new code.

## Chat and roll dice

### Send a message

1. Type in **Room chat** at the bottom, then press **Enter** or select **Send**. Press **Shift+Enter** for a new line. Each message can contain up to 2,000 characters, and the room keeps the latest 500 messages. They are visible from all scenes and the waiting area. If **Retry to confirm delivery** appears, use it to check the original message and avoid sending it twice.

### Roll the dice

1. Open **Dice** on the left. To roll two six-sided dice, select **+ D6** twice, then select **Roll**. To add a constant, enter it in **Constant (integer)** after choosing the dice. For example, enter 3 for 2D6 + 3. You can select up to 20 dice per roll.
2. Use **−** on a row to remove one die or **-All** to remove all dice of that type. **Clear selection** resets every die count and the constant to zero. OpenKeg keeps your selection after each roll so you can roll it again.
3. Public roll results pop up for everyone in the room. If you miss the animation, check **Roll history** at the bottom. If **Retry to confirm result** appears, use it to retrieve the result of the same roll.
4. To keep roll results private from players, the GM can turn on **Shared secret roll**. It applies to both the GM's regular rolls and quick rolls from character sheets. Turn it off when you're finished so subsequent GM rolls are public again.

## Set up scenes and floors

### Put down your first map as GM

1. Select **Scene1** at the top to open the default empty scene in a new room. Select **＋ Add scene** to create a new scene. A room holds up to ten scenes, each with floors −3 through 3.
2. On the left, select **Scenes** → **Open 2D map editor**. Put a static PNG, JPEG, or WebP image in UserData/Maps and select it from the asset list. You can also choose a file to import or drag an image into the editor, then select the image.
3. Press **PageUp** or **PageDown** in the editor to choose a floor. Enter the map's width and height in grid squares, then select **Add map**. Select the map to drag it into position, resize it by dragging an edge or corner, or rotate it 90° clockwise. Maps must fit within the floor's 200 × 200 grid, and each map on the same floor must occupy a separate area.
4. Select **Apply changes** to show the layout in the room. If you use **Undo** to revert the draft, select **Apply changes** again. If moving or shrinking a map would leave an existing token or object without a place to stand, move the piece somewhere it fits before changing the map.

If Windows cannot start image isolation, you can still view the draft. Follow the message to check the package or Windows permissions, then select **Rescan map images**. Editing, importing, and applying changes resume after a successful scan. You can keep the draft and close the editor while the core is still running.

### Control what players can see as GM

1. Right-click a scene tab to rename, publish, hide, or delete the scene. Drag the tabs to reorder them. New scenes start hidden. Once a scene is public, players can enter it on their own. If you hide or delete a scene, any players in it return to the waiting area.
2. In **Scenes** on the left, use the **Public** checkbox to show or hide a floor. To change visibility for a single map, select it in the scene and choose **Publish selected map** or **Hide selected map** on the left. Players can see a map when the scene, floor, and map are all public. Adjust **Room floor spacing (1–50 grids)** in the same panel to change the gap between floors for everyone.

   When you hide a floor or an individual map, the GM sees thin gray diagonal stripes on the affected artwork in the 3D view. A divider separates **Room floor spacing** from every action below it. Selecting a map adds its visibility control below the line. New maps start with their own visibility set to public. If the scene and floor are already public, players can see the new map when you apply the changes.
3. To bring everyone to the same scene, enter a public scene and select **Gather players in this scene** in the **Scenes** panel. This moves online players to your scene.
4. If a scene gets stuck loading, select **Reload scene**. If a placeholder appears, the GM should follow the on-screen prompt to check the source image. If the 3D view stops working, select **Retry 3D scene**. You can still chat and roll dice while you wait.

### Cover unexplored areas with fog as GM

1. Move the camera to the floor you want to edit. On the right, select **Fog** → **Create fog**. Hold the left mouse button on a map square and drag to select an area. The fog applies when you release the button, on the floor that was in focus when you started dragging. Press **Esc** before releasing to cancel.
2. When the group explores a new area, select **Remove fog** and drag over the squares you want to reveal. Use the opposite mode to correct a mistaken selection.
3. Fog affects a token or object only when it covers every square the piece occupies. An otherwise visible token appears dimmed to players who can view its character sheet and disappears from other players' views. By default, a fully covered object is visible as a dimmed image only to players who can edit it. The GM can turn off **Hide in fog** in the object's **GM settings** so players who could already see it can still see it. The visibility settings for the scene, floor, map, token, and object still apply.

## Explore the map and use scene tools

1. Select a public scene from the tabs at the top and wait for the map to load. Players can select **Return to waiting** in **Scenes**. Players can stay in different scenes. When the GM gathers the group, players move to the chosen scene and can switch scenes again afterward.

### Move the camera

1. Click the map area to activate keyboard controls. Expand **Controls** in **Scenes** on the left to see your current shortcuts.
2. Use these default controls.

   * Pan with **W / A / S / D**, or drag with the middle mouse button held down.
   * Rotate with **Q / E**, or drag with the right mouse button held down.
   * Zoom in or out with **C / V**, or scroll the mouse wheel.
   * Raise or lower the camera by holding **R / F**.
   * Jump to the floor above or below with **PageUp / PageDown**.
3. Select **Top view** on the right to look straight down and temporarily hide floors above the camera's height. Raise the camera or turn off **Top view** to see higher floors. **Center** moves the camera back to the center of the map area on the current floor. **Coordinates** shows which square you're pointing at.
4. If an upper floor blocks what you're trying to select, switch that floor from **Normal** to **Translucent (click through)** in **Scenes** on the left. You can then click what's below it. This changes only your view.
5. To reassign or disable shortcuts, open **Settings**, make your changes, then select **Save settings**. If two actions use the same key, reassign one before saving. Scene shortcuts are paused while you type.

### Measure a distance or point to a square

1. Turn on **Measure** on the right. Hold the left mouse button and drag from one square to another. People in the same scene see the line and distance until you release the button. Distance is measured in grid squares on the horizontal plane. A diagonal step counts as one square, and height differences between floors are ignored. The GM can change the room's **Distance per grid** in **Settings**.
2. Turn on **Point** and click a square. People in the same scene who can see the square will see a brief colored ring.
3. When you're done measuring or pointing, select the active tool again to turn it off and resume dragging tokens or objects with the left mouse button.
4. To change the color of your measurements and pointers, select **Change color** in **Settings**, pick a color, then select **Save settings**.

## Create character sheets and templates

### Prepare a template from the home screen

1. Open **Character Sheet Template Editor** and select **New template**, or use **Import JSON** to bring in an existing template. The template defines which fields appear on a character sheet.
2. Add a row, then add the columns you need. Use **Number**, **Text**, or **Paragraph** to store values, or use a **Checkbox column** to track uses. A checkbox column can contain one to eight boxes. A paragraph takes up a whole row. Drag rows to reorder them.
3. To calculate a value automatically, choose **Calculated number** and use the **Available field references** menu to insert the fields you need. For example, insert a reference to Strength and add + 2 to display Strength plus 2. To use different formulas depending on whether a box is checked, choose **Conditional calculated number** and enter a formula for each state.
4. For a one-click roll, set the field's **Special purpose** to **Quick roll** and enter a **Roll formula** such as 1D20 + 2. You can also use the menu to insert values from other fields. To show a health bar and AC on the token, assign the relevant number fields the **Current HP**, **Maximum HP**, **Temporary HP**, or **AC** purpose.
5. Select **Preview** to try entering numbers, toggle checkboxes, and check the dice and modifiers for quick rolls. The preview shows what would be rolled without rolling any dice. Select **Save** when ready. Later template edits apply only to sheets created from the updated template.

### Create and share character sheets in a room

1. As GM, open **Character sheets** → **Create from template**, choose a template, then select **Create and open**. Enter the character's name, the token's size in grid squares, and any other details. Field changes are sent when you confirm them or leave the field.
2. The GM can select **Choose GM character image** to use an image from UserData/CharacterImages. A player with editing permission can select **Choose an image to upload to GM** to upload an image from their own computer. To remove the current image, select **Clear card image**.
3. As GM, open **Visibility and editing permissions** on the sheet, select **Visible to all players**, check the online players who can edit it, and confirm. Players can open sheets they can view from **Character sheets** on the left and move the windows by dragging their title bars. Players with read-only access can view the sheet. Editing permission is required to fill in fields or use **Quick roll**. Clearing **Visible to all players** revokes players' editing permissions and closes any copies they have open.
4. The GM can duplicate or delete a sheet from the list. A duplicate starts as a private sheet. Deleting a sheet also removes its tokens from every scene. Review the confirmation list first.

## Use tokens and scene objects

### Put a character on the map

1. Enter a scene and move the camera to a floor with a map. As GM or a player with permission to edit the character sheet, open the sheet and select **Generate token** in the title bar. A single map on that floor must have room for the entire token. Each character sheet can have one token per scene.
2. Once a token exists, **Generate token** becomes **Find token**. Anyone who can see the token can use this button to move their camera to it. You can also click or right-click the token and select **View card** or the character sheet name beneath it. If tokens overlap, choose from the list.
3. The GM can select a token to hide or publish it. In **Settings**, the GM can change **Room token display mode** to make tokens stand upright or lie flat on the map. A public token can use the image from a private character sheet. Only players with permission to view the sheet can see its name and stats.

### Place a scene object

1. As GM, enter a scene with a map and open **Objects** on the left. Put an image in UserData/ObjectImages and select **Rescan object materials**, or select **Import object image**.
2. Choose an image and a **Display mode**. A flat object uses width and depth. A standing object uses width and height. Each dimension can range from 1 to 50 grid squares. Select **Generate object** to place it on the floor in focus. Its base must fit entirely on one map.
3. Select the object and expand **GM settings** to replace the image, set visibility, or change **Hide in fog**. Check players under **Online PL editors** to let them move, rotate, resize, switch between standing and flat modes, or delete that object.

### Move, rotate, or delete pieces

1. Drag a token or object you can control with the left mouse button. The piece moves to its new position when you release the button. While dragging, you can raise or lower the camera to drop it on another floor's map. If you drop it on an empty area or somewhere the whole piece won't fit, it returns to its original position. Press **Esc** to cancel. If someone else is using it, wait for them to release it and try again.
2. Select the piece and drag its rotation ring. Rotation snaps in 15° increments. Hold **Shift** to rotate freely. Drag any of the four corners of an object to resize it. When a token and object overlap, clicks select the token by default. Turn on **Prefer objects** on the right to select the object first.
3. Select the piece, choose **Delete token** or **Delete object**, and confirm. Deleting a token keeps its character sheet and any tokens in other scenes. Deleting an object keeps its source image.

### Adjust health and mark conditions

1. Select a token you can control and open **Adjust health**. Enter a negative number for damage or a positive number for healing, then select **Confirm adjustment**. Damage uses temporary HP first, and healing can restore health up to maximum HP. Tokens for the same character sheet update together across scenes. If you can't see a health bar, check that you can view the sheet and that its template has valid current and maximum HP fields.
2. Select a token you can control, open **Status icons**, and select an icon to add it. Select it again to remove it. Each token can have up to eight different icons, and each icon applies only to that token. The GM can put images in UserData/StatusIcons and select **Refresh** in the same menu to update the icon choices for the room.

## Play room music

1. As GM, put MP3, OGG (Vorbis or Opus), or WAV (PCM) files in UserData/Music. Open **Music** on the left and select **Refresh music folder**. Each track can be up to 30 minutes long and 100 MiB in size.
2. Choose a **Pending track** and select **Play**. Use **Pause** to resume later from the same spot, **Stop** to return to the beginning, or **Loop this track** to repeat the current track.
3. Players can listen in any scene or the waiting area. If the browser blocks audio, select **Enable room audio**. Everyone can adjust **My volume** independently. Setting it to 0% mutes the audio. If you still hear nothing, check whether the browser tab is muted and verify the Windows audio output.

## Save, load, and back up a session

### Save the current session as GM

1. Open **Saves** on the left and select **Save now**. With **Enable autosave** turned on, OpenKeg saves every 10 minutes by default. You can change the interval to 5 or 30 minutes. OpenKeg keeps the three latest autosaves. Turning autosave off keeps the existing save files.
2. A save includes only applied scene layouts and confirmed changes. Before saving, apply any map drafts and wait for character sheet edits to be sent. Regular saves (.trpgsave) need the source images, so keep the asset folders.

### Resume a session or undo a load as GM

1. Host and enter a room, then open **Saves**. Choose a manual save or autosave and select **Load selected save / restore snapshot**. Review any missing-image warnings and the scope of the changes, then confirm. Missing images appear as placeholders after loading.
2. After a successful load, everyone stays connected and returns to the waiting area. Pending actions are canceled, chat and roll history are cleared, and music stops. Players select a scene again, and the GM grants character sheet editing and object permissions again to the appropriate players.
3. To return to the point just before loading, choose **Pre-load recovery snapshots (images not included)** in the save list and load the snapshot with the appropriate timestamp. Recovery restores only the confirmed session progress from that point. Chat, roll history, music, and unapplied drafts are unavailable after recovery.

### Hand off a session or move it to another computer as GM

1. Select **Backups** → **Export current room backup**. Wait for processing to finish, then select **Download completed backup** to get a .trpgbackup file. If files are missing, restore the source images in use and try again.
2. Host a room in another copy of OpenKeg, then select **Backups** → **Select and import backup**. When the import finishes, select **Open Saves**, choose the newly added manual save, and confirm the load.
3. A complete backup includes confirmed room progress, the character sheet templates in use, and the source images in use. Move music files and unused assets separately. Saves and backups omit the room password, chat, roll history, and music playback progress. Both regular saves and complete backups can contain private character sheets and hidden scenes. Keep these unencrypted files private.
4. To move local settings, all assets, and music together, stop the local service first, then copy the entire OpenKeg folder.

## Keep character sheets and assets

### Take a character sheet with you

1. Open the character sheet and wait for edits to be sent, then select **Save to this computer**. The GM can save their own sheets. Players need permission to view the sheet, and the GM must turn on **Allow PL asset downloads** in **Settings**.
2. The complete character sheet (.trpgcard) is saved in your UserData/Cards folder. It includes the confirmed field values, template, and image. Images players receive are processed for safety and may differ from the GM's source files.
3. To use the sheet in another room, have the GM put the file in their UserData/Cards folder and select **Import a saved card** in the character sheet list. This creates a new private sheet. To update an existing sheet, open it and select **Import filled card data**, then choose a card saved with the same template. This replaces the current sheet's filled-in values, so check which sheet you have open first.

### Take an image or template with you

1. When the GM allows downloads, players can open **Save** on the left, select a template JSON, map image, character image, or object image they have permission to save, then select **Save to this computer**. Follow the on-screen confirmation to find the file in your UserData folder. To take the map layout with you, have the GM export a complete backup.

