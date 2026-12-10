/**
 * Procedural Chibigurumi Fujita Kotone (casl-0000 casual outfit) SVG fallback sprite.
 * Faithfully reflects her official features from D:\Data\Source\gakumas:
 *   - Honey-blonde fluffy hair + braided twin-tails + dark ribbon bows + white pearl hairpins
 *   - Warm golden-amber embroidered plush eyes + soft peach blush
 *   - Mint-aqua (#88EBDC) + lilac (#D79CE0) + cream (#FAF8F2) retro color-block windbreaker
 *   - Butter-yellow (#F9C862) "Spring" sweatshirt + purple tartan pleated skirt + yellow sneakers
 *   - Clean Chibigurumi plush proportions (no top ball-chain strap)
 */

function renderEyesAndMouth(action) {
  switch (action) {
    case 'idle_blink':
    case 'sleep_start':
    case 'sleep_loop':
      return `
        <path d="M77 95 Q85 101 93 95" fill="none" stroke="#5A391E" stroke-width="3.6" stroke-linecap="round"/>
        <path d="M117 95 Q125 101 133 95" fill="none" stroke="#5A391E" stroke-width="3.6" stroke-linecap="round"/>
        <path d="M101 108 Q105 111 109 108" fill="none" stroke="#B86B5E" stroke-width="2.4" stroke-linecap="round"/>
      `;
    case 'happy_pat':
      return `
        <path d="M76 96 Q85 87 94 96" fill="none" stroke="#5A391E" stroke-width="3.8" stroke-linecap="round"/>
        <path d="M116 96 Q125 87 134 96" fill="none" stroke="#5A391E" stroke-width="3.8" stroke-linecap="round"/>
        <path d="M97 107 Q105 116 113 107" fill="#F28A8A" stroke="#8C433B" stroke-width="2.2" stroke-linecap="round"/>
      `;
    case 'pout':
      return `
        <path d="M76 89 L94 92" stroke="#5A391E" stroke-width="3" stroke-linecap="round"/>
        <path d="M134 89 L116 92" stroke="#5A391E" stroke-width="3" stroke-linecap="round"/>
        <ellipse cx="85" cy="96" rx="7.5" ry="6.2" fill="#75491F"/>
        <ellipse cx="85" cy="98" rx="5.5" ry="3.8" fill="#E8B84B"/>
        <circle cx="82" cy="93.5" r="2.2" fill="#FFFDF5"/>
        <ellipse cx="125" cy="96" rx="7.5" ry="6.2" fill="#75491F"/>
        <ellipse cx="125" cy="98" rx="5.5" ry="3.8" fill="#E8B84B"/>
        <circle cx="122" cy="93.5" r="2.2" fill="#FFFDF5"/>
        <path d="M98 111 Q105 106 112 111" fill="none" stroke="#8C433B" stroke-width="2.8" stroke-linecap="round"/>
      `;
    case 'bounce_dizzy':
      return `
        <path d="M85 95 m-7 0 a7 7 0 1 0 14 0 a5 5 0 1 0 -10 0 a3 3 0 1 0 6 0" fill="none" stroke="#5A391E" stroke-width="2.6" stroke-linecap="round"/>
        <path d="M125 95 m-7 0 a7 7 0 1 0 14 0 a5 5 0 1 0 -10 0 a3 3 0 1 0 6 0" fill="none" stroke="#5A391E" stroke-width="2.6" stroke-linecap="round"/>
        <ellipse cx="105" cy="110" rx="5" ry="3.6" fill="#F28A8A" stroke="#8C433B" stroke-width="2"/>
      `;
    case 'dangle':
      return `
        <ellipse cx="85" cy="95" rx="8.5" ry="9.5" fill="#75491F"/>
        <ellipse cx="85" cy="98" rx="6" ry="5.5" fill="#E8B84B"/>
        <circle cx="82" cy="91.5" r="3" fill="#FFFDF5"/>
        <ellipse cx="125" cy="95" rx="8.5" ry="9.5" fill="#75491F"/>
        <ellipse cx="125" cy="98" rx="6" ry="5.5" fill="#E8B84B"/>
        <circle cx="122" cy="91.5" r="3" fill="#FFFDF5"/>
        <ellipse cx="105" cy="110" rx="5.5" ry="4.5" fill="#F28A8A" stroke="#8C433B" stroke-width="2"/>
      `;
    case 'coin_sparkle':
      return `
        <ellipse cx="85" cy="95" rx="9" ry="9.5" fill="#75491F"/>
        <ellipse cx="85" cy="97.5" rx="6.6" ry="6" fill="#FFD24C"/>
        <path d="M85 88 L87 93 L92 95 L87 97 L85 102 L83 97 L78 95 L83 93 Z" fill="#FFFDF5"/>
        <ellipse cx="125" cy="95" rx="9" ry="9.5" fill="#75491F"/>
        <ellipse cx="125" cy="97.5" rx="6.6" ry="6" fill="#FFD24C"/>
        <path d="M125 88 L127 93 L132 95 L127 97 L125 102 L123 97 L118 95 L123 93 Z" fill="#FFFDF5"/>
        <path d="M96 107 Q105 118 114 107 Z" fill="#F28A8A" stroke="#8C433B" stroke-width="2.2" stroke-linejoin="round"/>
      `;
    case 'idol_cheer':
      return `
        <ellipse cx="85" cy="95" rx="8.5" ry="9" fill="#75491F"/>
        <ellipse cx="85" cy="97.5" rx="6" ry="5" fill="#E8B84B"/>
        <circle cx="82" cy="92" r="2.8" fill="#FFFDF5"/>
        <path d="M116 95 Q125 88 134 95" fill="none" stroke="#5A391E" stroke-width="3.8" stroke-linecap="round"/>
        <path d="M96 107 Q105 117 114 107" fill="#F28A8A" stroke="#8C433B" stroke-width="2.2" stroke-linecap="round"/>
      `;
    default:
      return `
        <ellipse cx="85" cy="95" rx="8.5" ry="9" fill="#75491F"/>
        <ellipse cx="85" cy="97.5" rx="6" ry="5" fill="#E8B84B"/>
        <circle cx="82" cy="91.5" r="2.8" fill="#FFFDF5"/>
        <circle cx="88" cy="99.5" r="1.4" fill="#FFF8D2"/>
        <ellipse cx="125" cy="95" rx="8.5" ry="9" fill="#75491F"/>
        <ellipse cx="125" cy="97.5" rx="6" ry="5" fill="#E8B84B"/>
        <circle cx="122" cy="91.5" r="2.8" fill="#FFFDF5"/>
        <circle cx="128" cy="99.5" r="1.4" fill="#FFF8D2"/>
        <path d="M98 108 Q102 111 105 108 Q108 111 112 108" fill="none" stroke="#8C433B" stroke-width="2.5" stroke-linecap="round"/>
      `;
  }
}

function renderArmPose(action) {
  if (action === 'dangle') {
    return `
      <!-- Raised dangling sleeves -->
      <ellipse cx="59" cy="126" rx="16" ry="12" transform="rotate(-35 59 126)" fill="#88EBDC" stroke="#4D8A82" stroke-width="2"/>
      <ellipse cx="151" cy="126" rx="16" ry="12" transform="rotate(35 151 126)" fill="#88EBDC" stroke="#4D8A82" stroke-width="2"/>
      <circle cx="48" cy="117" r="6.5" fill="#FFE7D1" stroke="#C79B7A" stroke-width="1.5"/>
      <circle cx="162" cy="117" r="6.5" fill="#FFE7D1" stroke="#C79B7A" stroke-width="1.5"/>
    `;
  }
  if (action === 'idol_cheer' || action === 'coin_sparkle') {
    return `
      <ellipse cx="56" cy="132" rx="16" ry="11" transform="rotate(-48 56 132)" fill="#88EBDC" stroke="#4D8A82" stroke-width="2"/>
      <ellipse cx="154" cy="132" rx="16" ry="11" transform="rotate(48 154 132)" fill="#88EBDC" stroke="#4D8A82" stroke-width="2"/>
      <circle cx="46" cy="120" r="6.5" fill="#FFE7D1" stroke="#C79B7A" stroke-width="1.5"/>
      <circle cx="164" cy="120" r="6.5" fill="#FFE7D1" stroke="#C79B7A" stroke-width="1.5"/>
    `;
  }
  return `
    <!-- Classic plush arms -->
    <ellipse cx="63" cy="146" rx="15" ry="11" transform="rotate(28 63 146)" fill="#88EBDC" stroke="#4D8A82" stroke-width="2"/>
    <ellipse cx="147" cy="146" rx="15" ry="11" transform="rotate(-28 147 146)" fill="#88EBDC" stroke="#4D8A82" stroke-width="2"/>
    <circle cx="53" cy="153" r="6" fill="#FFE7D1" stroke="#C79B7A" stroke-width="1.5"/>
    <circle cx="157" cy="153" r="6" fill="#FFE7D1" stroke="#C79B7A" stroke-width="1.5"/>
  `;
}

export function renderProceduralKotoneSvg(action = 'idle') {
  const isSleep = action === 'sleep_loop' || action === 'sleep_start';
  const bodyOffsetY = isSleep ? 8 : 0;

  return `
  <svg viewBox="0 0 210 210" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="ktnHair" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#FCE9A8"/>
        <stop offset="100%" stop-color="#EDC46E"/>
      </linearGradient>
      <linearGradient id="ktnSkin" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#FFF2E3"/>
        <stop offset="100%" stop-color="#FFE1C8"/>
      </linearGradient>
    </defs>

    <g transform="translate(0, ${bodyOffsetY})">
      <!-- Back fluffy twin-tail braids (left & right) -->
      <g stroke="#B88E44" stroke-width="2" fill="url(#ktnHair)">
        <ellipse cx="52" cy="112" rx="13" ry="11"/>
        <ellipse cx="47" cy="127" rx="11.5" ry="10"/>
        <ellipse cx="43" cy="141" rx="9.5" ry="9"/>
        <path d="M40 148 Q36 158 44 162 Q49 156 48 148 Z"/>

        <ellipse cx="158" cy="112" rx="13" ry="11"/>
        <ellipse cx="163" cy="127" rx="11.5" ry="10"/>
        <ellipse cx="167" cy="141" rx="9.5" ry="9"/>
        <path d="M170 148 Q174 158 166 162 Q161 156 162 148 Z"/>
      </g>

      <!-- Dark charcoal braid ribbon bows -->
      <g fill="#423936">
        <path d="M56 105 L47 100 L49 109 Z M56 105 L65 101 L63 110 Z"/>
        <circle cx="56" cy="105" r="2.6"/>
        <path d="M154 105 L145 101 L147 110 Z M154 105 L163 100 L161 109 Z"/>
        <circle cx="154" cy="105" r="2.6"/>
      </g>

      <!-- Plush sneakers & white socks -->
      <rect x="82" y="170" width="14" height="12" rx="5" fill="#FAF8F2" stroke="#C8C1B4" stroke-width="1.5"/>
      <rect x="114" y="170" width="14" height="12" rx="5" fill="#FAF8F2" stroke="#C8C1B4" stroke-width="1.5"/>
      <ellipse cx="88" cy="187" rx="14" ry="9" fill="#F2AE3B" stroke="#7A5226" stroke-width="2"/>
      <ellipse cx="88" cy="190" rx="12" ry="4" fill="#FAF8F2"/>
      <ellipse cx="122" cy="187" rx="14" ry="9" fill="#F2AE3B" stroke="#7A5226" stroke-width="2"/>
      <ellipse cx="122" cy="190" rx="12" ry="4" fill="#FAF8F2"/>

      <!-- Purple tartan pleated skirt -->
      <path d="M74 158 L136 158 L143 176 Q105 182 67 176 Z" fill="#5D5196" stroke="#3E356B" stroke-width="2"/>
      <path d="M84 159 L81 177 M98 159 L97 178 M112 159 L113 178 M126 159 L129 177" stroke="#A696D8" stroke-width="1.6" opacity="0.75"/>
      <path d="M71 168 L139 168" stroke="#E0B6D6" stroke-width="1.4" opacity="0.65"/>

      <!-- Oversized casl-0000 body: Mint + Lilac + Cream windbreaker over yellow Spring sweatshirt -->
      <path d="M68 122 Q105 114 142 122 L146 160 Q105 166 64 160 Z" fill="#FAF8F2" stroke="#4D8A82" stroke-width="2"/>
      <!-- Lilac chevron band -->
      <path d="M66 135 L86 144 L86 155 L65 147 Z" fill="#D79CE0"/>
      <path d="M144 135 L124 144 L124 155 L145 147 Z" fill="#D79CE0"/>
      <!-- Mint lower panels -->
      <path d="M65 146 L86 154 L86 161 L64 160 Z" fill="#88EBDC"/>
      <path d="M145 146 L124 154 L124 161 L146 160 Z" fill="#88EBDC"/>
      <!-- Inner butter-yellow Spring sweatshirt -->
      <path d="M85 121 L125 121 L126 161 L84 161 Z" fill="#F9C862" stroke="#C99635" stroke-width="1.6"/>
      <path d="M94 121 Q105 127 116 121" fill="none" stroke="#FAF8F2" stroke-width="3" stroke-linecap="round"/>
      <text x="105" y="146" text-anchor="middle" font-size="11.5" font-weight="800" font-style="italic" fill="#E86A4A" stroke="#FFFDF5" stroke-width="0.6" font-family="Georgia, serif">Spring</text>

      <!-- Plush arms -->
      ${renderArmPose(action)}

      <!-- Plush Chibigurumi big round head -->
      <ellipse cx="105" cy="84" rx="54" ry="48" fill="url(#ktnHair)" stroke="#B88E44" stroke-width="2.2"/>
      <!-- Face -->
      <ellipse cx="105" cy="92" rx="44" ry="37" fill="url(#ktnSkin)" stroke="#D9A882" stroke-width="1.6"/>

      <!-- Soft peach blush -->
      <ellipse cx="73" cy="104" rx="8.5" ry="5" fill="#FA9E9E" opacity="0.52"/>
      <ellipse cx="137" cy="104" rx="8.5" ry="5" fill="#FA9E9E" opacity="0.52"/>

      <!-- Eyes & mouth -->
      ${renderEyesAndMouth(action)}

      <!-- Fluffy honey-blonde bangs -->
      <path d="M55 78 Q62 42 105 40 Q148 42 155 78 Q144 65 135 80 Q124 64 114 81 Q104 65 94 81 Q82 64 73 80 Q65 66 55 78 Z"
            fill="url(#ktnHair)" stroke="#B88E44" stroke-width="2" stroke-linejoin="round"/>
      <!-- Signature pastel-blue top hair highlight halo -->
      <path d="M90 48 Q105 42 120 48" fill="none" stroke="#DCEAF8" stroke-width="4.5" stroke-linecap="round" opacity="0.85"/>

      <!-- Iconic white pearl hairpins on viewer's right (Kotone's left bangs) -->
      <g fill="#FFFDF8" stroke="#C8B99B" stroke-width="0.9">
        <circle cx="138" cy="70" r="2.7"/>
        <circle cx="143" cy="72" r="2.7"/>
        <circle cx="140" cy="76" r="2.7"/>
        <circle cx="146" cy="78" r="2.5"/>
      </g>
    </g>
  </svg>
  `;
}
