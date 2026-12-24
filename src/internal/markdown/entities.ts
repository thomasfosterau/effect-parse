import { at } from "../array.js"

/**
 * The named character references of HTML that end in a semicolon, from
 * https://html.spec.whatwg.org/entities.json: names with the characters they
 * stand for, separated by white space. The table is built on first use.
 */
const source = `
AElig \u00c6 AMP,amp & Aacute \u00c1 Abreve \u0102 Acirc \u00c2 Acy \u0410 Afr \u{1d504} Agrave \u00c0
Alpha \u0391 Amacr \u0100 And \u2a53 Aogon \u0104 Aopf \u{1d538} ApplyFunction,af \u2061 Aring,angst \u00c5
Ascr \u{1d49c} Assign,colone,coloneq \u2254 Atilde \u00c3 Auml \u00c4
Backslash,setminus,setmn,smallsetminus,ssetmn \u2216 Barv \u2ae7 Barwed,doublebarwedge \u2306 Bcy \u0411
Because,becaus,because \u2235 Bernoullis,Bscr,bernou \u212c Beta \u0392 Bfr \u{1d505} Bopf \u{1d539}
Breve,breve \u02d8 Bumpeq,HumpDownHump,bump \u224e CHcy \u0427 COPY,copy \u00a9 Cacute \u0106 Cap \u22d2
CapitalDifferentialD,DD \u2145 Cayleys,Cfr \u212d Ccaron \u010c Ccedil \u00c7 Ccirc \u0108 Cconint \u2230
Cdot \u010a Cedilla,cedil \u00b8 CenterDot,centerdot,middot \u00b7 Chi \u03a7 CircleDot,odot \u2299
CircleMinus,ominus \u2296 CirclePlus,oplus \u2295 CircleTimes,otimes \u2297
ClockwiseContourIntegral,cwconint \u2232 CloseCurlyDoubleQuote,rdquo,rdquor \u201d
CloseCurlyQuote,rsquo,rsquor \u2019 Colon,Proportion \u2237 Colone \u2a74 Congruent,equiv \u2261
Conint,DoubleContourIntegral \u222f ContourIntegral,conint,oint \u222e Copf,complexes \u2102
Coproduct,coprod \u2210 CounterClockwiseContourIntegral,awconint \u2233 Cross \u2a2f Cscr \u{1d49e}
Cup \u22d3 CupCap,asympeq \u224d DDotrahd \u2911 DJcy \u0402 DScy \u0405 DZcy \u040f Dagger,ddagger \u2021
Darr \u21a1 Dashv,DoubleLeftTee \u2ae4 Dcaron \u010e Dcy \u0414 Del,nabla \u2207 Delta \u0394 Dfr \u{1d507}
DiacriticalAcute,acute \u00b4 DiacriticalDot,dot \u02d9 DiacriticalDoubleAcute,dblac \u02dd
DiacriticalGrave,grave \` DiacriticalTilde,tilde \u02dc Diamond,diam,diamond \u22c4 DifferentialD,dd \u2146
Dopf \u{1d53b} Dot,DoubleDot,die,uml \u00a8 DotDot \u20dc DotEqual,doteq,esdot \u2250
DoubleDownArrow,Downarrow,dArr \u21d3 DoubleLeftArrow,Leftarrow,lArr \u21d0
DoubleLeftRightArrow,Leftrightarrow,hArr,iff \u21d4 DoubleLongLeftArrow,Longleftarrow,xlArr \u27f8
DoubleLongLeftRightArrow,Longleftrightarrow,xhArr \u27fa DoubleLongRightArrow,Longrightarrow,xrArr \u27f9
DoubleRightArrow,Implies,Rightarrow,rArr \u21d2 DoubleRightTee,vDash \u22a8
DoubleUpArrow,Uparrow,uArr \u21d1 DoubleUpDownArrow,Updownarrow,vArr \u21d5
DoubleVerticalBar,par,parallel,shortparallel,spar \u2225 DownArrow,ShortDownArrow,darr,downarrow \u2193
DownArrowBar \u2913 DownArrowUpArrow,duarr \u21f5 DownBreve \u0311 DownLeftRightVector \u2950
DownLeftTeeVector \u295e DownLeftVector,leftharpoondown,lhard \u21bd DownLeftVectorBar \u2956
DownRightTeeVector \u295f DownRightVector,rhard,rightharpoondown \u21c1 DownRightVectorBar \u2957
DownTee,top \u22a4 DownTeeArrow,mapstodown \u21a7 Dscr \u{1d49f} Dstrok \u0110 ENG \u014a ETH \u00d0
Eacute \u00c9 Ecaron \u011a Ecirc \u00ca Ecy \u042d Edot \u0116 Efr \u{1d508} Egrave \u00c8
Element,in,isin,isinv \u2208 Emacr \u0112 EmptySmallSquare \u25fb EmptyVerySmallSquare \u25ab Eogon \u0118
Eopf \u{1d53c} Epsilon \u0395 Equal \u2a75 EqualTilde,eqsim,esim \u2242
Equilibrium,rightleftharpoons,rlhar \u21cc Escr,expectation \u2130 Esim \u2a73 Eta \u0397 Euml \u00cb
Exists,exist \u2203 ExponentialE,ee,exponentiale \u2147 Fcy \u0424 Ffr \u{1d509} FilledSmallSquare \u25fc
FilledVerySmallSquare,blacksquare,squarf,squf \u25aa Fopf \u{1d53d} ForAll,forall \u2200
Fouriertrf,Fscr \u2131 GJcy \u0403 GT,gt > Gamma \u0393 Gammad \u03dc Gbreve \u011e Gcedil \u0122
Gcirc \u011c Gcy \u0413 Gdot \u0120 Gfr \u{1d50a} Gg,ggg \u22d9 Gopf \u{1d53e} GreaterEqual,ge,geq \u2265
GreaterEqualLess,gel,gtreqless \u22db GreaterFullEqual,gE,geqq \u2267 GreaterGreater \u2aa2
GreaterLess,gl,gtrless \u2277 GreaterSlantEqual,geqslant,ges \u2a7e GreaterTilde,gsim,gtrsim \u2273
Gscr \u{1d4a2} Gt,NestedGreaterGreater,gg \u226b HARDcy \u042a Hacek,caron \u02c7 Hat ^ Hcirc \u0124
Hfr,Poincareplane \u210c HilbertSpace,Hscr,hamilt \u210b Hopf,quaternions \u210d HorizontalLine,boxh \u2500
Hstrok \u0126 HumpEqual,bumpe,bumpeq \u224f IEcy \u0415 IJlig \u0132 IOcy \u0401 Iacute \u00cd Icirc \u00ce
Icy \u0418 Idot \u0130 Ifr,Im,image,imagpart \u2111 Igrave \u00cc Imacr \u012a ImaginaryI,ii \u2148
Int \u222c Integral,int \u222b Intersection,bigcap,xcap \u22c2 InvisibleComma,ic \u2063
InvisibleTimes,it \u2062 Iogon \u012e Iopf \u{1d540} Iota \u0399 Iscr,imagline \u2110 Itilde \u0128
Iukcy \u0406 Iuml \u00cf Jcirc \u0134 Jcy \u0419 Jfr \u{1d50d} Jopf \u{1d541} Jscr \u{1d4a5} Jsercy \u0408
Jukcy \u0404 KHcy \u0425 KJcy \u040c Kappa \u039a Kcedil \u0136 Kcy \u041a Kfr \u{1d50e} Kopf \u{1d542}
Kscr \u{1d4a6} LJcy \u0409 LT,lt < Lacute \u0139 Lambda \u039b Lang \u27ea Laplacetrf,Lscr,lagran \u2112
Larr,twoheadleftarrow \u219e Lcaron \u013d Lcedil \u013b Lcy \u041b LeftAngleBracket,lang,langle \u27e8
LeftArrow,ShortLeftArrow,larr,leftarrow,slarr \u2190 LeftArrowBar,larrb \u21e4
LeftArrowRightArrow,leftrightarrows,lrarr \u21c6 LeftCeiling,lceil \u2308 LeftDoubleBracket,lobrk \u27e6
LeftDownTeeVector \u2961 LeftDownVector,dharl,downharpoonleft \u21c3 LeftDownVectorBar \u2959
LeftFloor,lfloor \u230a LeftRightArrow,harr,leftrightarrow \u2194 LeftRightVector \u294e
LeftTee,dashv \u22a3 LeftTeeArrow,mapstoleft \u21a4 LeftTeeVector \u295a
LeftTriangle,vartriangleleft,vltri \u22b2 LeftTriangleBar \u29cf
LeftTriangleEqual,ltrie,trianglelefteq \u22b4 LeftUpDownVector \u2951 LeftUpTeeVector \u2960
LeftUpVector,uharl,upharpoonleft \u21bf LeftUpVectorBar \u2958 LeftVector,leftharpoonup,lharu \u21bc
LeftVectorBar \u2952 LessEqualGreater,leg,lesseqgtr \u22da LessFullEqual,lE,leqq \u2266
LessGreater,lessgtr,lg \u2276 LessLess \u2aa1 LessSlantEqual,leqslant,les \u2a7d
LessTilde,lesssim,lsim \u2272 Lfr \u{1d50f} Ll \u22d8 Lleftarrow,lAarr \u21da Lmidot \u013f
LongLeftArrow,longleftarrow,xlarr \u27f5 LongLeftRightArrow,longleftrightarrow,xharr \u27f7
LongRightArrow,longrightarrow,xrarr \u27f6 Lopf \u{1d543} LowerLeftArrow,swarr,swarrow \u2199
LowerRightArrow,searr,searrow \u2198 Lsh,lsh \u21b0 Lstrok \u0141 Lt,NestedLessLess,ll \u226a Map \u2905
Mcy \u041c MediumSpace \u205f Mellintrf,Mscr,phmmat \u2133 Mfr \u{1d510} MinusPlus,mnplus,mp \u2213
Mopf \u{1d544} Mu \u039c NJcy \u040a Nacute \u0143 Ncaron \u0147 Ncedil \u0145 Ncy \u041d
NegativeMediumSpace,NegativeThickSpace,NegativeThinSpace,NegativeVeryThinSpace,ZeroWidthSpace \u200b
Nfr \u{1d511} NoBreak \u2060 NonBreakingSpace,nbsp \u00a0 Nopf,naturals \u2115 Not \u2aec
NotCongruent,nequiv \u2262 NotCupCap \u226d NotDoubleVerticalBar,npar,nparallel,nshortparallel,nspar \u2226
NotElement,notin,notinva \u2209 NotEqual,ne \u2260 NotEqualTilde,nesim \u2242\u0338
NotExists,nexist,nexists \u2204 NotGreater,ngt,ngtr \u226f NotGreaterEqual,nge,ngeq \u2271
NotGreaterFullEqual,ngE,ngeqq \u2267\u0338 NotGreaterGreater,nGtv \u226b\u0338 NotGreaterLess,ntgl \u2279
NotGreaterSlantEqual,ngeqslant,nges \u2a7e\u0338 NotGreaterTilde,ngsim \u2275
NotHumpDownHump,nbump \u224e\u0338 NotHumpEqual,nbumpe \u224f\u0338
NotLeftTriangle,nltri,ntriangleleft \u22ea NotLeftTriangleBar \u29cf\u0338
NotLeftTriangleEqual,nltrie,ntrianglelefteq \u22ec NotLess,nless,nlt \u226e NotLessEqual,nle,nleq \u2270
NotLessGreater,ntlg \u2278 NotLessLess,nLtv \u226a\u0338 NotLessSlantEqual,nleqslant,nles \u2a7d\u0338
NotLessTilde,nlsim \u2274 NotNestedGreaterGreater \u2aa2\u0338 NotNestedLessLess \u2aa1\u0338
NotPrecedes,npr,nprec \u2280 NotPrecedesEqual,npre,npreceq \u2aaf\u0338 NotPrecedesSlantEqual,nprcue \u22e0
NotReverseElement,notni,notniva \u220c NotRightTriangle,nrtri,ntriangleright \u22eb
NotRightTriangleBar \u29d0\u0338 NotRightTriangleEqual,nrtrie,ntrianglerighteq \u22ed
NotSquareSubset \u228f\u0338 NotSquareSubsetEqual,nsqsube \u22e2 NotSquareSuperset \u2290\u0338
NotSquareSupersetEqual,nsqsupe \u22e3 NotSubset,nsubset,vnsub \u2282\u20d2
NotSubsetEqual,nsube,nsubseteq \u2288 NotSucceeds,nsc,nsucc \u2281
NotSucceedsEqual,nsce,nsucceq \u2ab0\u0338 NotSucceedsSlantEqual,nsccue \u22e1 NotSucceedsTilde \u227f\u0338
NotSuperset,nsupset,vnsup \u2283\u20d2 NotSupersetEqual,nsupe,nsupseteq \u2289 NotTilde,nsim \u2241
NotTildeEqual,nsime,nsimeq \u2244 NotTildeFullEqual,ncong \u2247 NotTildeTilde,nap,napprox \u2249
NotVerticalBar,nmid,nshortmid,nsmid \u2224 Nscr \u{1d4a9} Ntilde \u00d1 Nu \u039d OElig \u0152 Oacute \u00d3
Ocirc \u00d4 Ocy \u041e Odblac \u0150 Ofr \u{1d512} Ograve \u00d2 Omacr \u014c Omega,ohm \u03a9
Omicron \u039f Oopf \u{1d546} OpenCurlyDoubleQuote,ldquo \u201c OpenCurlyQuote,lsquo \u2018 Or \u2a54
Oscr \u{1d4aa} Oslash \u00d8 Otilde \u00d5 Otimes \u2a37 Ouml \u00d6 OverBar,oline \u203e OverBrace \u23de
OverBracket,tbrk \u23b4 OverParenthesis \u23dc PartialD,part \u2202 Pcy \u041f Pfr \u{1d513} Phi \u03a6
Pi \u03a0 PlusMinus,plusmn,pm \u00b1 Popf,primes \u2119 Pr \u2abb Precedes,pr,prec \u227a
PrecedesEqual,pre,preceq \u2aaf PrecedesSlantEqual,prcue,preccurlyeq \u227c
PrecedesTilde,precsim,prsim \u227e Prime \u2033 Product,prod \u220f
Proportional,prop,propto,varpropto,vprop \u221d Pscr \u{1d4ab} Psi \u03a8 QUOT,quot " Qfr \u{1d514}
Qopf,rationals \u211a Qscr \u{1d4ac} RBarr,drbkarow \u2910 REG,circledR,reg \u00ae Racute \u0154 Rang \u27eb
Rarr,twoheadrightarrow \u21a0 Rarrtl \u2916 Rcaron \u0158 Rcedil \u0156 Rcy \u0420
Re,Rfr,real,realpart \u211c ReverseElement,SuchThat,ni,niv \u220b
ReverseEquilibrium,leftrightharpoons,lrhar \u21cb ReverseUpEquilibrium,duhar \u296f Rho \u03a1
RightAngleBracket,rang,rangle \u27e9 RightArrow,ShortRightArrow,rarr,rightarrow,srarr \u2192
RightArrowBar,rarrb \u21e5 RightArrowLeftArrow,rightleftarrows,rlarr \u21c4 RightCeiling,rceil \u2309
RightDoubleBracket,robrk \u27e7 RightDownTeeVector \u295d RightDownVector,dharr,downharpoonright \u21c2
RightDownVectorBar \u2955 RightFloor,rfloor \u230b RightTee,vdash \u22a2 RightTeeArrow,map,mapsto \u21a6
RightTeeVector \u295b RightTriangle,vartriangleright,vrtri \u22b3 RightTriangleBar \u29d0
RightTriangleEqual,rtrie,trianglerighteq \u22b5 RightUpDownVector \u294f RightUpTeeVector \u295c
RightUpVector,uharr,upharpoonright \u21be RightUpVectorBar \u2954 RightVector,rharu,rightharpoonup \u21c0
RightVectorBar \u2953 Ropf,reals \u211d RoundImplies \u2970 Rrightarrow,rAarr \u21db Rscr,realine \u211b
Rsh,rsh \u21b1 RuleDelayed \u29f4 SHCHcy \u0429 SHcy \u0428 SOFTcy \u042c Sacute \u015a Sc \u2abc
Scaron \u0160 Scedil \u015e Scirc \u015c Scy \u0421 Sfr \u{1d516} ShortUpArrow,UpArrow,uarr,uparrow \u2191
Sigma \u03a3 SmallCircle,compfn \u2218 Sopf \u{1d54a} Sqrt,radic \u221a Square,squ,square \u25a1
SquareIntersection,sqcap \u2293 SquareSubset,sqsub,sqsubset \u228f
SquareSubsetEqual,sqsube,sqsubseteq \u2291 SquareSuperset,sqsup,sqsupset \u2290
SquareSupersetEqual,sqsupe,sqsupseteq \u2292 SquareUnion,sqcup \u2294 Sscr \u{1d4ae} Star,sstarf \u22c6
Sub,Subset \u22d0 SubsetEqual,sube,subseteq \u2286 Succeeds,sc,succ \u227b SucceedsEqual,sce,succeq \u2ab0
SucceedsSlantEqual,sccue,succcurlyeq \u227d SucceedsTilde,scsim,succsim \u227f Sum,sum \u2211
Sup,Supset \u22d1 Superset,sup,supset \u2283 SupersetEqual,supe,supseteq \u2287 THORN \u00de
TRADE,trade \u2122 TSHcy \u040b TScy \u0426 Tab \u0009 Tau \u03a4 Tcaron \u0164 Tcedil \u0162 Tcy \u0422
Tfr \u{1d517} Therefore,there4,therefore \u2234 Theta \u0398 ThickSpace \u205f\u200a ThinSpace,thinsp \u2009
Tilde,sim,thicksim,thksim \u223c TildeEqual,sime,simeq \u2243 TildeFullEqual,cong \u2245
TildeTilde,ap,approx,asymp,thickapprox,thkap \u2248 Topf \u{1d54b} TripleDot,tdot \u20db Tscr \u{1d4af}
Tstrok \u0166 Uacute \u00da Uarr \u219f Uarrocir \u2949 Ubrcy \u040e Ubreve \u016c Ucirc \u00db Ucy \u0423
Udblac \u0170 Ufr \u{1d518} Ugrave \u00d9 Umacr \u016a UnderBar,lowbar _ UnderBrace \u23df
UnderBracket,bbrk \u23b5 UnderParenthesis \u23dd Union,bigcup,xcup \u22c3 UnionPlus,uplus \u228e
Uogon \u0172 Uopf \u{1d54c} UpArrowBar \u2912 UpArrowDownArrow,udarr \u21c5
UpDownArrow,updownarrow,varr \u2195 UpEquilibrium,udhar \u296e UpTee,bot,bottom,perp \u22a5
UpTeeArrow,mapstoup \u21a5 UpperLeftArrow,nwarr,nwarrow \u2196 UpperRightArrow,nearr,nearrow \u2197
Upsi,upsih \u03d2 Upsilon \u03a5 Uring \u016e Uscr \u{1d4b0} Utilde \u0168 Uuml \u00dc VDash \u22ab
Vbar \u2aeb Vcy \u0412 Vdash \u22a9 Vdashl \u2ae6 Vee,bigvee,xvee \u22c1 Verbar,Vert \u2016
VerticalBar,mid,shortmid,smid \u2223 VerticalLine,verbar,vert | VerticalSeparator \u2758
VerticalTilde,wr,wreath \u2240 VeryThinSpace,hairsp \u200a Vfr \u{1d519} Vopf \u{1d54d} Vscr \u{1d4b1}
Vvdash \u22aa Wcirc \u0174 Wedge,bigwedge,xwedge \u22c0 Wfr \u{1d51a} Wopf \u{1d54e} Wscr \u{1d4b2}
Xfr \u{1d51b} Xi \u039e Xopf \u{1d54f} Xscr \u{1d4b3} YAcy \u042f YIcy \u0407 YUcy \u042e Yacute \u00dd
Ycirc \u0176 Ycy \u042b Yfr \u{1d51c} Yopf \u{1d550} Yscr \u{1d4b4} Yuml \u0178 ZHcy \u0416 Zacute \u0179
Zcaron \u017d Zcy \u0417 Zdot \u017b Zeta \u0396 Zfr,zeetrf \u2128 Zopf,integers \u2124 Zscr \u{1d4b5}
aacute \u00e1 abreve \u0103 ac,mstpos \u223e acE \u223e\u0333 acd \u223f acirc \u00e2 acy \u0430
aelig \u00e6 afr \u{1d51e} agrave \u00e0 alefsym,aleph \u2135 alpha \u03b1 amacr \u0101 amalg \u2a3f
and,wedge \u2227 andand \u2a55 andd \u2a5c andslope \u2a58 andv \u2a5a ang,angle \u2220 ange \u29a4
angmsd,measuredangle \u2221 angmsdaa \u29a8 angmsdab \u29a9 angmsdac \u29aa angmsdad \u29ab angmsdae \u29ac
angmsdaf \u29ad angmsdag \u29ae angmsdah \u29af angrt \u221f angrtvb \u22be angrtvbd \u299d angsph \u2222
angzarr \u237c aogon \u0105 aopf \u{1d552} apE \u2a70 apacir \u2a6f ape,approxeq \u224a apid \u224b apos '
aring \u00e5 ascr \u{1d4b6} ast,midast * atilde \u00e3 auml \u00e4 awint \u2a11 bNot \u2aed
backcong,bcong \u224c backepsilon,bepsi \u03f6 backprime,bprime \u2035 backsim,bsim \u223d
backsimeq,bsime \u22cd barvee \u22bd barwed,barwedge \u2305 bbrktbrk \u23b6 bcy \u0431 bdquo,ldquor \u201e
bemptyv \u29b0 beta \u03b2 beth \u2136 between,twixt \u226c bfr \u{1d51f} bigcirc,xcirc \u25ef
bigodot,xodot \u2a00 bigoplus,xoplus \u2a01 bigotimes,xotime \u2a02 bigsqcup,xsqcup \u2a06
bigstar,starf \u2605 bigtriangledown,xdtri \u25bd bigtriangleup,xutri \u25b3 biguplus,xuplus \u2a04
bkarow,rbarr \u290d blacklozenge,lozf \u29eb blacktriangle,utrif \u25b4 blacktriangledown,dtrif \u25be
blacktriangleleft,ltrif \u25c2 blacktriangleright,rtrif \u25b8 blank \u2423 blk12 \u2592 blk14 \u2591
blk34 \u2593 block \u2588 bne =\u20e5 bnequiv \u2261\u20e5 bnot \u2310 bopf \u{1d553} bowtie \u22c8
boxDL \u2557 boxDR \u2554 boxDl \u2556 boxDr \u2553 boxH \u2550 boxHD \u2566 boxHU \u2569 boxHd \u2564
boxHu \u2567 boxUL \u255d boxUR \u255a boxUl \u255c boxUr \u2559 boxV \u2551 boxVH \u256c boxVL \u2563
boxVR \u2560 boxVh \u256b boxVl \u2562 boxVr \u255f boxbox \u29c9 boxdL \u2555 boxdR \u2552 boxdl \u2510
boxdr \u250c boxhD \u2565 boxhU \u2568 boxhd \u252c boxhu \u2534 boxminus,minusb \u229f boxplus,plusb \u229e
boxtimes,timesb \u22a0 boxuL \u255b boxuR \u2558 boxul \u2518 boxur \u2514 boxv \u2502 boxvH \u256a
boxvL \u2561 boxvR \u255e boxvh \u253c boxvl \u2524 boxvr \u251c brvbar \u00a6 bscr \u{1d4b7} bsemi \u204f
bsol \\ bsolb \u29c5 bsolhsub \u27c8 bull,bullet \u2022 bumpE \u2aae cacute \u0107 cap \u2229 capand \u2a44
capbrcup \u2a49 capcap \u2a4b capcup \u2a47 capdot \u2a40 caps \u2229\ufe00 caret \u2041 ccaps \u2a4d
ccaron \u010d ccedil \u00e7 ccirc \u0109 ccups \u2a4c ccupssm \u2a50 cdot \u010b cemptyv \u29b2 cent \u00a2
cfr \u{1d520} chcy \u0447 check,checkmark \u2713 chi \u03c7 cir \u25cb cirE \u29c3 circ \u02c6
circeq,cire \u2257 circlearrowleft,olarr \u21ba circlearrowright,orarr \u21bb circledS,oS \u24c8
circledast,oast \u229b circledcirc,ocir \u229a circleddash,odash \u229d cirfnint \u2a10 cirmid \u2aef
cirscir \u29c2 clubs,clubsuit \u2663 colon : comma , commat @ comp,complement \u2201 congdot \u2a6d
copf \u{1d554} copysr \u2117 crarr \u21b5 cross \u2717 cscr \u{1d4b8} csub \u2acf csube \u2ad1 csup \u2ad0
csupe \u2ad2 ctdot \u22ef cudarrl \u2938 cudarrr \u2935 cuepr,curlyeqprec \u22de cuesc,curlyeqsucc \u22df
cularr,curvearrowleft \u21b6 cularrp \u293d cup \u222a cupbrcap \u2a48 cupcap \u2a46 cupcup \u2a4a
cupdot \u228d cupor \u2a45 cups \u222a\ufe00 curarr,curvearrowright \u21b7 curarrm \u293c
curlyvee,cuvee \u22ce curlywedge,cuwed \u22cf curren \u00a4 cwint \u2231 cylcty \u232d dHar \u2965
dagger \u2020 daleth \u2138 dash,hyphen \u2010 dbkarow,rBarr \u290f dcaron \u010f dcy \u0434
ddarr,downdownarrows \u21ca ddotseq,eDDot \u2a77 deg \u00b0 delta \u03b4 demptyv \u29b1 dfisht \u297f
dfr \u{1d521} diamondsuit,diams \u2666 digamma,gammad \u03dd disin \u22f2 div,divide \u00f7
divideontimes,divonx \u22c7 djcy \u0452 dlcorn,llcorner \u231e dlcrop \u230d dollar $ dopf \u{1d555}
doteqdot,eDot \u2251 dotminus,minusd \u2238 dotplus,plusdo \u2214 dotsquare,sdotb \u22a1
drcorn,lrcorner \u231f drcrop \u230c dscr \u{1d4b9} dscy \u0455 dsol \u29f6 dstrok \u0111 dtdot \u22f1
dtri,triangledown \u25bf dwangle \u29a6 dzcy \u045f dzigrarr \u27ff eacute \u00e9 easter \u2a6e
ecaron \u011b ecir,eqcirc \u2256 ecirc \u00ea ecolon,eqcolon \u2255 ecy \u044d edot \u0117
efDot,fallingdotseq \u2252 efr \u{1d522} eg \u2a9a egrave \u00e8 egs,eqslantgtr \u2a96 egsdot \u2a98
el \u2a99 elinters \u23e7 ell \u2113 els,eqslantless \u2a95 elsdot \u2a97 emacr \u0113
empty,emptyset,emptyv,varnothing \u2205 emsp \u2003 emsp13 \u2004 emsp14 \u2005 eng \u014b ensp \u2002
eogon \u0119 eopf \u{1d556} epar \u22d5 eparsl \u29e3 eplus \u2a71 epsi,epsilon \u03b5
epsiv,straightepsilon,varepsilon \u03f5 equals = equest,questeq \u225f equivDD \u2a78 eqvparsl \u29e5
erDot,risingdotseq \u2253 erarr \u2971 escr \u212f eta \u03b7 eth \u00f0 euml \u00eb euro \u20ac excl !
fcy \u0444 female \u2640 ffilig \ufb03 fflig \ufb00 ffllig \ufb04 ffr \u{1d523} filig \ufb01 fjlig fj
flat \u266d fllig \ufb02 fltns \u25b1 fnof \u0192 fopf \u{1d557} fork,pitchfork \u22d4 forkv \u2ad9
fpartint \u2a0d frac12,half \u00bd frac13 \u2153 frac14 \u00bc frac15 \u2155 frac16 \u2159 frac18 \u215b
frac23 \u2154 frac25 \u2156 frac34 \u00be frac35 \u2157 frac38 \u215c frac45 \u2158 frac56 \u215a
frac58 \u215d frac78 \u215e frasl \u2044 frown,sfrown \u2322 fscr \u{1d4bb} gEl,gtreqqless \u2a8c
gacute \u01f5 gamma \u03b3 gap,gtrapprox \u2a86 gbreve \u011f gcirc \u011d gcy \u0433 gdot \u0121
gescc \u2aa9 gesdot \u2a80 gesdoto \u2a82 gesdotol \u2a84 gesl \u22db\ufe00 gesles \u2a94 gfr \u{1d524}
gimel \u2137 gjcy \u0453 glE \u2a92 gla \u2aa5 glj \u2aa4 gnE,gneqq \u2269 gnap,gnapprox \u2a8a
gne,gneq \u2a88 gnsim \u22e7 gopf \u{1d558} gscr \u210a gsime \u2a8e gsiml \u2a90 gtcc \u2aa7 gtcir \u2a7a
gtdot,gtrdot \u22d7 gtlPar \u2995 gtquest \u2a7c gtrarr \u2978 gvertneqq,gvnE \u2269\ufe00 hardcy \u044a
harrcir \u2948 harrw,leftrightsquigarrow \u21ad hbar,hslash,planck,plankv \u210f hcirc \u0125
hearts,heartsuit \u2665 hellip,mldr \u2026 hercon \u22b9 hfr \u{1d525} hksearow,searhk \u2925
hkswarow,swarhk \u2926 hoarr \u21ff homtht \u223b hookleftarrow,larrhk \u21a9 hookrightarrow,rarrhk \u21aa
hopf \u{1d559} horbar \u2015 hscr \u{1d4bd} hstrok \u0127 hybull \u2043 iacute \u00ed icirc \u00ee
icy \u0438 iecy \u0435 iexcl \u00a1 ifr \u{1d526} igrave \u00ec iiiint,qint \u2a0c iiint,tint \u222d
iinfin \u29dc iiota \u2129 ijlig \u0133 imacr \u012b imath,inodot \u0131 imof \u22b7 imped \u01b5
incare \u2105 infin \u221e infintie \u29dd intcal,intercal \u22ba intlarhk \u2a17 intprod,iprod \u2a3c
iocy \u0451 iogon \u012f iopf \u{1d55a} iota \u03b9 iquest \u00bf iscr \u{1d4be} isinE \u22f9 isindot \u22f5
isins \u22f4 isinsv \u22f3 itilde \u0129 iukcy \u0456 iuml \u00ef jcirc \u0135 jcy \u0439 jfr \u{1d527}
jmath \u0237 jopf \u{1d55b} jscr \u{1d4bf} jsercy \u0458 jukcy \u0454 kappa \u03ba kappav,varkappa \u03f0
kcedil \u0137 kcy \u043a kfr \u{1d528} kgreen \u0138 khcy \u0445 kjcy \u045c kopf \u{1d55c} kscr \u{1d4c0}
lAtail \u291b lBarr \u290e lEg,lesseqqgtr \u2a8b lHar \u2962 lacute \u013a laemptyv \u29b4 lambda \u03bb
langd \u2991 lap,lessapprox \u2a85 laquo \u00ab larrbfs \u291f larrfs \u291d larrlp,looparrowleft \u21ab
larrpl \u2939 larrsim \u2973 larrtl,leftarrowtail \u21a2 lat \u2aab latail \u2919 late \u2aad
lates \u2aad\ufe00 lbarr \u290c lbbrk \u2772 lbrace,lcub { lbrack,lsqb [ lbrke \u298b lbrksld \u298f
lbrkslu \u298d lcaron \u013e lcedil \u013c lcy \u043b ldca \u2936 ldrdhar \u2967 ldrushar \u294b ldsh \u21b2
le,leq \u2264 leftleftarrows,llarr \u21c7 leftthreetimes,lthree \u22cb lescc \u2aa8 lesdot \u2a7f
lesdoto \u2a81 lesdotor \u2a83 lesg \u22da\ufe00 lesges \u2a93 lessdot,ltdot \u22d6 lfisht \u297c
lfr \u{1d529} lgE \u2a91 lharul \u296a lhblk \u2584 ljcy \u0459 llhard \u296b lltri \u25fa lmidot \u0140
lmoust,lmoustache \u23b0 lnE,lneqq \u2268 lnap,lnapprox \u2a89 lne,lneq \u2a87 lnsim \u22e6 loang \u27ec
loarr \u21fd longmapsto,xmap \u27fc looparrowright,rarrlp \u21ac lopar \u2985 lopf \u{1d55d} loplus \u2a2d
lotimes \u2a34 lowast \u2217 loz,lozenge \u25ca lpar ( lparlt \u2993 lrhard \u296d lrm \u200e lrtri \u22bf
lsaquo \u2039 lscr \u{1d4c1} lsime \u2a8d lsimg \u2a8f lsquor,sbquo \u201a lstrok \u0142 ltcc \u2aa6
ltcir \u2a79 ltimes \u22c9 ltlarr \u2976 ltquest \u2a7b ltrPar \u2996 ltri,triangleleft \u25c3
lurdshar \u294a luruhar \u2966 lvertneqq,lvnE \u2268\ufe00 mDDot \u223a macr,strns \u00af male \u2642
malt,maltese \u2720 marker \u25ae mcomma \u2a29 mcy \u043c mdash \u2014 mfr \u{1d52a} mho \u2127
micro \u00b5 midcir \u2af0 minus \u2212 minusdu \u2a2a mlcp \u2adb models \u22a7 mopf \u{1d55e}
mscr \u{1d4c2} mu \u03bc multimap,mumap \u22b8 nGg \u22d9\u0338 nGt \u226b\u20d2 nLeftarrow,nlArr \u21cd
nLeftrightarrow,nhArr \u21ce nLl \u22d8\u0338 nLt \u226a\u20d2 nRightarrow,nrArr \u21cf nVDash \u22af
nVdash \u22ae nacute \u0144 nang \u2220\u20d2 napE \u2a70\u0338 napid \u224b\u0338 napos \u0149
natur,natural \u266e ncap \u2a43 ncaron \u0148 ncedil \u0146 ncongdot \u2a6d\u0338 ncup \u2a42 ncy \u043d
ndash \u2013 neArr \u21d7 nearhk \u2924 nedot \u2250\u0338 nesear,toea \u2928 nfr \u{1d52b}
nharr,nleftrightarrow \u21ae nhpar \u2af2 nis \u22fc nisd \u22fa njcy \u045a nlE,nleqq \u2266\u0338
nlarr,nleftarrow \u219a nldr \u2025 nopf \u{1d55f} not \u00ac notinE \u22f9\u0338 notindot \u22f5\u0338
notinvb \u22f7 notinvc \u22f6 notnivb \u22fe notnivc \u22fd nparsl \u2afd\u20e5 npart \u2202\u0338
npolint \u2a14 nrarr,nrightarrow \u219b nrarrc \u2933\u0338 nrarrw \u219d\u0338 nscr \u{1d4c3} nsub \u2284
nsubE,nsubseteqq \u2ac5\u0338 nsup \u2285 nsupE,nsupseteqq \u2ac6\u0338 ntilde \u00f1 nu \u03bd num #
numero \u2116 numsp \u2007 nvDash \u22ad nvHarr \u2904 nvap \u224d\u20d2 nvdash \u22ac nvge \u2265\u20d2
nvgt >\u20d2 nvinfin \u29de nvlArr \u2902 nvle \u2264\u20d2 nvlt <\u20d2 nvltrie \u22b4\u20d2 nvrArr \u2903
nvrtrie \u22b5\u20d2 nvsim \u223c\u20d2 nwArr \u21d6 nwarhk \u2923 nwnear \u2927 oacute \u00f3 ocirc \u00f4
ocy \u043e odblac \u0151 odiv \u2a38 odsold \u29bc oelig \u0153 ofcir \u29bf ofr \u{1d52c} ogon \u02db
ograve \u00f2 ogt \u29c1 ohbar \u29b5 olcir \u29be olcross \u29bb olt \u29c0 omacr \u014d omega \u03c9
omicron \u03bf omid \u29b6 oopf \u{1d560} opar \u29b7 operp \u29b9 or,vee \u2228 ord \u2a5d
order,orderof,oscr \u2134 ordf \u00aa ordm \u00ba origof \u22b6 oror \u2a56 orslope \u2a57 orv \u2a5b
oslash \u00f8 osol \u2298 otilde \u00f5 otimesas \u2a36 ouml \u00f6 ovbar \u233d para \u00b6 parsim \u2af3
parsl \u2afd pcy \u043f percnt % period . permil \u2030 pertenk \u2031 pfr \u{1d52d} phi \u03c6
phiv,straightphi,varphi \u03d5 phone \u260e pi \u03c0 piv,varpi \u03d6 planckh \u210e plus + plusacir \u2a23
pluscir \u2a22 plusdu \u2a25 pluse \u2a72 plussim \u2a26 plustwo \u2a27 pointint \u2a15 popf \u{1d561}
pound \u00a3 prE \u2ab3 prap,precapprox \u2ab7 precnapprox,prnap \u2ab9 precneqq,prnE \u2ab5
precnsim,prnsim \u22e8 prime \u2032 profalar \u232e profline \u2312 profsurf \u2313 prurel \u22b0
pscr \u{1d4c5} psi \u03c8 puncsp \u2008 qfr \u{1d52e} qopf \u{1d562} qprime \u2057 qscr \u{1d4c6}
quatint \u2a16 quest ? rAtail \u291c rHar \u2964 race \u223d\u0331 racute \u0155 raemptyv \u29b3
rangd \u2992 range \u29a5 raquo \u00bb rarrap \u2975 rarrbfs \u2920 rarrc \u2933 rarrfs \u291e rarrpl \u2945
rarrsim \u2974 rarrtl,rightarrowtail \u21a3 rarrw,rightsquigarrow \u219d ratail \u291a ratio \u2236
rbbrk \u2773 rbrace,rcub } rbrack,rsqb ] rbrke \u298c rbrksld \u298e rbrkslu \u2990 rcaron \u0159
rcedil \u0157 rcy \u0440 rdca \u2937 rdldhar \u2969 rdsh \u21b3 rect \u25ad rfisht \u297d rfr \u{1d52f}
rharul \u296c rho \u03c1 rhov,varrho \u03f1 rightrightarrows,rrarr \u21c9 rightthreetimes,rthree \u22cc
ring \u02da rlm \u200f rmoust,rmoustache \u23b1 rnmid \u2aee roang \u27ed roarr \u21fe ropar \u2986
ropf \u{1d563} roplus \u2a2e rotimes \u2a35 rpar ) rpargt \u2994 rppolint \u2a12 rsaquo \u203a
rscr \u{1d4c7} rtimes \u22ca rtri,triangleright \u25b9 rtriltri \u29ce ruluhar \u2968 rx \u211e
sacute \u015b scE \u2ab4 scap,succapprox \u2ab8 scaron \u0161 scedil \u015f scirc \u015d
scnE,succneqq \u2ab6 scnap,succnapprox \u2aba scnsim,succnsim \u22e9 scpolint \u2a13 scy \u0441 sdot \u22c5
sdote \u2a66 seArr \u21d8 sect \u00a7 semi ; seswar,tosa \u2929 sext \u2736 sfr \u{1d530} sharp \u266f
shchcy \u0449 shcy \u0448 shy \u00ad sigma \u03c3 sigmaf,sigmav,varsigma \u03c2 simdot \u2a6a simg \u2a9e
simgE \u2aa0 siml \u2a9d simlE \u2a9f simne \u2246 simplus \u2a24 simrarr \u2972 smashp \u2a33
smeparsl \u29e4 smile,ssmile \u2323 smt \u2aaa smte \u2aac smtes \u2aac\ufe00 softcy \u044c sol /
solb \u29c4 solbar \u233f sopf \u{1d564} spades,spadesuit \u2660 sqcaps \u2293\ufe00 sqcups \u2294\ufe00
sscr \u{1d4c8} star \u2606 sub,subset \u2282 subE,subseteqq \u2ac5 subdot \u2abd subedot \u2ac3
submult \u2ac1 subnE,subsetneqq \u2acb subne,subsetneq \u228a subplus \u2abf subrarr \u2979 subsim \u2ac7
subsub \u2ad5 subsup \u2ad3 sung \u266a sup1 \u00b9 sup2 \u00b2 sup3 \u00b3 supE,supseteqq \u2ac6
supdot \u2abe supdsub \u2ad8 supedot \u2ac4 suphsol \u27c9 suphsub \u2ad7 suplarr \u297b supmult \u2ac2
supnE,supsetneqq \u2acc supne,supsetneq \u228b supplus \u2ac0 supsim \u2ac8 supsub \u2ad4 supsup \u2ad6
swArr \u21d9 swnwar \u292a szlig \u00df target \u2316 tau \u03c4 tcaron \u0165 tcedil \u0163 tcy \u0442
telrec \u2315 tfr \u{1d531} theta \u03b8 thetasym,thetav,vartheta \u03d1 thorn \u00fe times \u00d7
timesbar \u2a31 timesd \u2a30 topbot \u2336 topcir \u2af1 topf \u{1d565} topfork \u2ada tprime \u2034
triangle,utri \u25b5 triangleq,trie \u225c tridot \u25ec triminus \u2a3a triplus \u2a39 trisb \u29cd
tritime \u2a3b trpezium \u23e2 tscr \u{1d4c9} tscy \u0446 tshcy \u045b tstrok \u0167 uHar \u2963
uacute \u00fa ubrcy \u045e ubreve \u016d ucirc \u00fb ucy \u0443 udblac \u0171 ufisht \u297e ufr \u{1d532}
ugrave \u00f9 uhblk \u2580 ulcorn,ulcorner \u231c ulcrop \u230f ultri \u25f8 umacr \u016b uogon \u0173
uopf \u{1d566} upsi,upsilon \u03c5 upuparrows,uuarr \u21c8 urcorn,urcorner \u231d urcrop \u230e uring \u016f
urtri \u25f9 uscr \u{1d4ca} utdot \u22f0 utilde \u0169 uuml \u00fc uwangle \u29a7 vBar \u2ae8 vBarv \u2ae9
vangrt \u299c varsubsetneq,vsubne \u228a\ufe00 varsubsetneqq,vsubnE \u2acb\ufe00
varsupsetneq,vsupne \u228b\ufe00 varsupsetneqq,vsupnE \u2acc\ufe00 vcy \u0432 veebar \u22bb veeeq \u225a
vellip \u22ee vfr \u{1d533} vopf \u{1d567} vscr \u{1d4cb} vzigzag \u299a wcirc \u0175 wedbar \u2a5f
wedgeq \u2259 weierp,wp \u2118 wfr \u{1d534} wopf \u{1d568} wscr \u{1d4cc} xfr \u{1d535} xi \u03be
xnis \u22fb xopf \u{1d569} xscr \u{1d4cd} yacute \u00fd yacy \u044f ycirc \u0177 ycy \u044b yen \u00a5
yfr \u{1d536} yicy \u0457 yopf \u{1d56a} yscr \u{1d4ce} yucy \u044e yuml \u00ff zacute \u017a zcaron \u017e
zcy \u0437 zdot \u017c zeta \u03b6 zfr \u{1d537} zhcy \u0436 zigrarr \u21dd zopf \u{1d56b} zscr \u{1d4cf}
zwj \u200d zwnj \u200c
`

let table: Map<string, string> | undefined

const build = (): Map<string, string> => {
  // The one value that is itself a separator
  const out = new Map([["NewLine", "\n"]])
  const words = source.slice(1, -1).split(/[ \n]/)
  for (let i = 0; i + 1 < words.length; i += 2) {
    for (const name of at(words, i).split(",")) out.set(name, at(words, i + 1))
  }
  return out
}

/** The characters that `&name;` stands for, or `undefined` when HTML has no such reference. */
export const lookup = (name: string): string | undefined => (table ??= build()).get(name)
